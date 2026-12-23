// CLAP audio embedding + trained classifier heads, shared by embed-worker.js and
// scripts/embed-cli.js so the parity check runs exactly the code the app runs.
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

// Plain CLAP: the text prompts, and the audio side when there is no tuned model.
export const MODEL_ID = 'Xenova/clap-htsat-unfused';

// Audio models the app can use, best first. Embeddings from different models must never be
// compared, and heads only fit the model they were trained on, so each pair moves together.
// The tuned one is CLAP fine-tuned on our own labels (training/distill/tune.py).
export const AUDIO_MODELS = [
  { id: 'clap-tuned-v2', dir: 'audio/clap-tuned-v2', heads: 'v2' },
  { id: 'clap', dir: null, heads: 'v1' },
];

// The first model whose files are present, or the one named by `want`.
export function pickAudioModel(modelsRoot, want) {
  const usable = AUDIO_MODELS.filter((m) => !m.dir || (
    existsSync(path.join(modelsRoot, m.dir, 'onnx', 'audio_model_quantized.onnx'))
    && existsSync(path.join(modelsRoot, 'heads', m.heads, 'manifest.json'))));
  return usable.find((m) => m.id === want) || usable[0];
}

// transformers.js settings are global and the audio and text models can load at the same time,
// so both go through here with the same values.
export function setupEnv(env, cacheDir, modelsRoot) {
  env.cacheDir = cacheDir;
  env.allowLocalModels = !!modelsRoot;
  if (modelsRoot) env.localModelPath = modelsRoot;
}

// modelsRoot and dir (from AUDIO_MODELS) load a model shipped with the app; without dir, plain CLAP.
export async function loadAudioModel(cacheDir, modelsRoot = null, dir = null) {
  const { AutoProcessor, ClapAudioModelWithProjection, cat, env } = await import('@huggingface/transformers');
  setupEnv(env, cacheDir, modelsRoot);
  if (dir) {
    // No fallback here: another model's embeddings would not match the rest of the library.
    const opts = { local_files_only: true };
    const processor = await AutoProcessor.from_pretrained(dir, opts);
    const model = await ClapAudioModelWithProjection.from_pretrained(dir, { ...opts, dtype: 'q8' });
    return { processor, model, cat, dtype: 'q8' };
  }
  const processor = await AutoProcessor.from_pretrained(MODEL_ID);
  let model, dtype = 'q8';
  try {
    model = await ClapAudioModelWithProjection.from_pretrained(MODEL_ID, { dtype: 'q8' });
  } catch {
    // Heads are trained on q8 embeddings; callers should not trust them after this fallback.
    model = await ClapAudioModelWithProjection.from_pretrained(MODEL_ID);
    dtype = 'fp32';
  }
  return { processor, model, cat, dtype };
}

export function l2NormalizeRows(data, n, dim) {
  for (let i = 0; i < n; i++) {
    const off = i * dim;
    let norm = 0;
    for (let k = 0; k < dim; k++) norm += data[off + k] * data[off + k];
    norm = Math.sqrt(norm) || 1;
    for (let k = 0; k < dim; k++) data[off + k] /= norm;
  }
}

// audios: Float32Array clips at 48 kHz. Returns one L2-normalised Float32Array per clip.
export async function embedAudio(m, audios) {
  // The feature extractor only takes one clip at a time, so extract each and
  // concatenate along the batch axis before a single forward pass.
  const each = [];
  for (const a of audios) each.push(await m.processor(a));
  const inputs = {};
  for (const k of Object.keys(each[0])) {
    inputs[k] = each.length === 1 ? each[0][k] : m.cat(each.map((e) => e[k]), 0);
  }
  const out = await m.model(inputs);
  const data = Float32Array.from(out.audio_embeds.data);
  const dim = data.length / audios.length;
  l2NormalizeRows(data, audios.length, dim);
  const embs = [];
  for (let i = 0; i < audios.length; i++) embs.push(data.slice(i * dim, (i + 1) * dim));
  return embs;
}

// ------------------------------------------------------------ trained heads

// Loads models/heads/<version>/manifest.json and every head ONNX it lists.
// Returns null when there is no heads folder, so the app keeps its zero-shot tagging.
export async function loadHeads(headsDir) {
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(path.join(headsDir, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
  const ort = await import('onnxruntime-node');
  const heads = {};
  for (const [task, h] of Object.entries(manifest.heads || {})) {
    const session = await ort.InferenceSession.create(path.join(headsDir, h.file));
    heads[task] = { ...h, session };
  }
  return { ort, manifest, heads };
}

// embs: Float32Array[] of manifest.input_dim. Returns { task: Float32Array[] of per-label scores }.
export async function runHeads(loaded, embs) {
  const dim = loaded.manifest.input_dim;
  const flat = new Float32Array(embs.length * dim);
  embs.forEach((e, i) => flat.set(e.subarray(0, dim), i * dim));
  const input = new loaded.ort.Tensor('float32', flat, [embs.length, dim]);
  const out = {};
  for (const [task, h] of Object.entries(loaded.heads)) {
    const scores = (await h.session.run({ embedding: input })).scores.data;
    const n = h.labels.length;
    out[task] = embs.map((_, i) => Float32Array.from(scores.subarray(i * n, (i + 1) * n)));
  }
  return out;
}

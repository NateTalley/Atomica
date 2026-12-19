// Worker thread: CLAP audio + text embeddings via transformers.js (ONNX runtime),
// plus the trained classifier heads that read those embeddings.
// The audio model ships with the app (models/audio/); plain CLAP, which still reads the text
// prompts, is downloaded once and cached in userData/models.
// Audio, text and heads share this worker: onnxruntime-node fatals if loaded in two threads.
import { parentPort, workerData } from 'node:worker_threads';
import { MODEL_ID, embedAudio, l2NormalizeRows, loadAudioModel, loadHeads, runHeads, setupEnv } from './clap.js';

let audioPromise = null;
let textPromise = null;
let headsPromise = null;

function ensureAudioModel() {
  if (!audioPromise) audioPromise = loadAudioModel(workerData.cacheDir, workerData.modelsRoot, workerData.audioDir);
  return audioPromise;
}

async function ensureTextModel() {
  if (!textPromise) {
    textPromise = (async () => {
      const { AutoTokenizer, ClapTextModelWithProjection, env } = await import('@huggingface/transformers');
      setupEnv(env, workerData.cacheDir, workerData.modelsRoot);
      const tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID);
      let model;
      try {
        model = await ClapTextModelWithProjection.from_pretrained(MODEL_ID, { dtype: 'q8' });
      } catch {
        model = await ClapTextModelWithProjection.from_pretrained(MODEL_ID);
      }
      return { tokenizer, model };
    })();
  }
  return textPromise;
}

// Heads were trained on q8 embeddings; with the fp32 fallback their scores mean nothing.
function ensureHeads() {
  if (!headsPromise) {
    headsPromise = (async () => {
      const m = await ensureAudioModel();
      if (m.dtype !== 'q8' || !workerData.headsDir) return null;
      return loadHeads(workerData.headsDir);
    })();
  }
  return headsPromise;
}

parentPort.on('message', async (msg) => {
  if (msg.type === 'embed-text') {
    try {
      const t = await ensureTextModel();
      const inputs = t.tokenizer(msg.texts, { padding: true, truncation: true });
      const out = await t.model(inputs);
      const src = out.text_embeds.data;
      const n = msg.texts.length;
      const dim = src.length / n;
      const embeds = Float32Array.from(src);
      l2NormalizeRows(embeds, n, dim);
      parentPort.postMessage({ type: 'text-embedded', embeds, dim, n }, [embeds.buffer]);
    } catch (err) {
      parentPort.postMessage({ type: 'text-error', error: String((err && err.message) || err) });
    }
    return;
  }

  if (msg.type === 'run-heads') {
    try {
      const loaded = await ensureHeads();
      if (!loaded) {
        parentPort.postMessage({ type: 'heads-unavailable' });
        return;
      }
      const scores = await runHeads(loaded, msg.embs);
      const labels = Object.fromEntries(Object.entries(loaded.heads).map(([t, h]) => [t, { labels: h.labels, thresholds: h.thresholds }]));
      parentPort.postMessage({ type: 'heads-scored', paths: msg.paths, scores, heads: labels, version: loaded.manifest.version });
    } catch (err) {
      parentPort.postMessage({ type: 'heads-error', error: String((err && err.message) || err) });
    }
    return;
  }

  if (msg.type !== 'embed-batch') return;
  const paths = msg.items.map((it) => it.path);
  let m;
  try {
    m = await ensureAudioModel();
  } catch (err) {
    // Model unavailable (offline / download failed): everything falls back to DSP-only.
    parentPort.postMessage({ type: 'embed-fatal', error: String((err && err.message) || err) });
    return;
  }
  try {
    const embs = await embedAudio(m, msg.items.map((it) => it.audio));
    parentPort.postMessage({ type: 'embedded', paths, embs }, embs.map((e) => e.buffer));
  } catch (err) {
    parentPort.postMessage({ type: 'embed-error', paths, error: String((err && err.message) || err) });
  }
});

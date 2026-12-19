// Worker thread: CLAP audio + text embeddings via transformers.js (ONNX runtime),
// plus the trained classifier heads that read those embeddings.
// The audio model ships with the app (models/audio/); plain CLAP, which still reads the text
// prompts, is downloaded once and cached in userData/models.
// Audio, text and heads share this worker: onnxruntime-node fatals if loaded in two threads.
import { parentPort, workerData } from 'node:worker_threads';
import { MODEL_ID, embedAudio, l2NormalizeRows, loadAudioModel, loadHeads, runHeads, setupEnv } from './clap.js';

const WHISPER_ID = 'Xenova/whisper-tiny';
const WHISPER_SR = 16000;
let audioPromise = null;
let textPromise = null;
let headsPromise = null;
let whisperPromise = null;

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

async function ensureWhisper() {
  if (!whisperPromise) {
    whisperPromise = (async () => {
      try {
        const { pipeline, env } = await import('@huggingface/transformers');
        setupEnv(env, workerData.cacheDir, workerData.modelsRoot);
        try {
          return await pipeline('automatic-speech-recognition', WHISPER_ID, { dtype: 'q8' });
        } catch {
          return await pipeline('automatic-speech-recognition', WHISPER_ID);
        }
      } catch (err) {
        whisperPromise = null;
        throw err;
      }
    })();
  }
  return whisperPromise;
}

function transcriptText(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  if (typeof result.text === 'string') return result.text;
  return '';
}

// Whisper's window is 30s. Longer files are split and the text is joined.
async function transcribeAudio(asr, audio) {
  const data = audio instanceof Float32Array ? audio : Float32Array.from(audio || []);
  if (!data.length) return '';
  const chunk = 30 * WHISPER_SR;
  const parts = [];
  for (let off = 0; off < data.length; off += chunk) {
    const slice = data.subarray(off, Math.min(data.length, off + chunk));
    if (slice.length < WHISPER_SR * 0.2 && parts.length) break;
    const input = slice.length === data.length ? data : slice.slice();
    const result = await asr(input, { return_timestamps: false });
    const text = transcriptText(result).replace(/\s+/g, ' ').trim();
    if (text) parts.push(text);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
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

  if (msg.type === 'transcribe') {
    try {
      const asr = await ensureWhisper();
      const text = await transcribeAudio(asr, msg.audio);
      parentPort.postMessage({ type: 'transcribed', path: msg.path, text });
    } catch (err) {
      parentPort.postMessage({
        type: 'transcribe-error',
        path: msg.path,
        error: String((err && err.message) || err),
      });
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

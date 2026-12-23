#!/usr/bin/env node
// Embed audio files exactly as the app does (dsp.js decode + resample, transformers.js q8 CLAP),
// for training/parity_check.py. Reads one path per line from --list, writes JSON lines to --out:
//   {"path": ..., "emb": [512 floats]} or {"path": ..., "error": "..."}
// With --heads <dir>, also runs the trained heads and adds "scores": {task: [...]}.
//
//   node scripts/embed-cli.js --list files.txt --out app_embeds.jsonl [--model clap-tuned-v2] [--heads models/heads/v2]
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyzeFile } from '../src/main/analysis/dsp.js';
import { AUDIO_MODELS, embedAudio, loadAudioModel, loadHeads, runHeads } from '../src/main/analysis/clap.js';

const BATCH = 8; // same as main.js EMBED_BATCH

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const list = arg('list');
const out = arg('out');
if (!list || !out) {
  console.error('usage: node scripts/embed-cli.js --list files.txt --out embeds.jsonl [--heads dir] [--cache dir]');
  process.exit(2);
}
const cacheDir = arg('cache', path.join(os.homedir(), '.cache', 'sample-man', 'models'));
const paths = (await fs.readFile(list, 'utf8')).split('\n').map((s) => s.trim()).filter(Boolean);

const want = arg('model', 'clap');
const spec = AUDIO_MODELS.find((x) => x.id === want);
if (!spec) throw new Error(`unknown --model ${want}`);
const m = await loadAudioModel(cacheDir, path.resolve('models'), spec.dir);
console.error(`${spec.id} loaded (${m.dtype}); ${paths.length} files`);
const heads = arg('heads') ? await loadHeads(path.resolve(arg('heads'))) : null;

const fh = await fs.open(out, 'w');
let done = 0;
for (let i = 0; i < paths.length; i += BATCH) {
  const ok = [];
  for (const p of paths.slice(i, i + BATCH)) {
    try {
      const { audio48 } = await analyzeFile(p, true);
      if (!audio48 || !audio48.length) throw new Error('no audio');
      ok.push({ path: p, audio: audio48 });
    } catch (e) {
      await fh.write(JSON.stringify({ path: p, error: String(e.message || e) }) + '\n');
    }
  }
  if (ok.length) {
    const embs = await embedAudio(m, ok.map((x) => x.audio));
    const scores = heads ? await runHeads(heads, embs) : null;
    for (let k = 0; k < ok.length; k++) {
      const row = { path: ok[k].path, dtype: m.dtype, emb: Array.from(embs[k]) };
      if (scores) row.scores = Object.fromEntries(Object.entries(scores).map(([t, s]) => [t, Array.from(s[k])]));
      await fh.write(JSON.stringify(row) + '\n');
    }
  }
  done += Math.min(BATCH, paths.length - i);
  process.stderr.write(`\r${done}/${paths.length}`);
}
await fh.close();
console.error(`\nwrote ${out}`);

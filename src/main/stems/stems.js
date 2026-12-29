// Stem splitting with Meta's DeFormer. The model needs PyTorch, so it runs in a Python child
// process (stem_runner.py) rather than in the ONNX worker.
//
// Nothing of DeFormer ships with Atomica. Its code and weights are CC BY-NC 4.0, so the first
// split downloads both from Meta, pinned to the revisions below, into userData/stems.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import '../../renderer/section-editor.js';

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stem_runner.py');
export const STEM_RATE = 44100;
export const MAX_SECONDS = 120;
const TORCH = 'torch==2.16.0';
const NUMPY = 'numpy>=1.26,<3';
const CODE_REV = '479901744958475bca09d0c1e52ae088752fb056';
const CODE_URL = `https://github.com/facebookresearch/DeFormer/archive/${CODE_REV}.tar.gz`;
const HF_REV = '5e8783ca563f997dc697bc10c0241a1e42d63ee7';
export const MODELS = {
  m: {
    file: 'deformer_m.pt', bytes: 610106807,
    sha256: '71e7349625f591af13ecfb2a6dee3411f80609be7066bb278826ef0952d6f7ae',
  },
  s: {
    file: 'deformer_s.pt', bytes: 184163829,
    sha256: 'b29e871046261030f0d8a589d7d5f6db57b5779897cd9c0c4ede0c9f18dd2718',
  },
};
// A stem this far below the loudest one is bleed, not an instrument in the sample.
const SILENT_BELOW_DB = 30;
const SILENT_FLOOR_DB = -55;

const exists = (p) => fs.access(p).then(() => true, () => false);

// PCI vendor ids -> the PyTorch build for that GPU. AMD has no Windows build, so it uses the CPU.
export function torchBuild(vendorIds) {
  if (vendorIds.includes(0x10de)) return 'cu132';
  if (vendorIds.includes(0x8086)) return 'xpu';
  return 'cpu';
}

export function levelDb(channels) {
  let sum = 0;
  let n = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
    n += ch.length;
  }
  return n ? 10 * Math.log10(sum / n + 1e-12) : -120;
}

export function markSilent(stems) {
  const top = Math.max(...stems.map((s) => s.db));
  for (const s of stems) s.silent = s.db < top - SILENT_BELOW_DB || s.db < SILENT_FLOOR_DB;
  return stems;
}

export function createStemSplitter({ baseDir, vendorIds, onProgress }) {
  const envDir = path.join(baseDir, 'env');
  const python = process.platform === 'win32'
    ? path.join(envDir, 'Scripts', 'python.exe') : path.join(envDir, 'bin', 'python');
  const codeDir = path.join(baseDir, `DeFormer-${CODE_REV}`);
  const envStamp = path.join(baseDir, 'env.json');
  const workDir = path.join(os.tmpdir(), `atomica-stems-${process.pid}`);
  let job = null; // { child, abort } while a split or a setup is running
  let results = null; // { path, stems } of the last finished split

  const build = async () => torchBuild(await vendorIds());
  const weightsPath = (model) => path.join(baseDir, 'weights', MODELS[model].file);

  async function envReady() {
    try {
      const stamp = JSON.parse(await fs.readFile(envStamp, 'utf8'));
      return stamp.torch === TORCH && stamp.build === await build() && await exists(python);
    } catch { return false; }
  }

  async function status(model) {
    const pick = MODELS[model] ? model : 'm';
    const env = await envReady();
    const code = await exists(path.join(codeDir, 'deformer', '__init__.py'));
    const weights = await exists(weightsPath(pick));
    return { ready: env && code && weights, needsRuntime: !env, build: await build(), modelBytes: weights ? 0 : MODELS[pick].bytes };
  }

  function checkCancelled() {
    if (job && job.abort.signal.aborted) throw new Error('cancelled');
  }

  function kill(child) {
    if (!child || child.exitCode != null) return;
    // A venv's python.exe is a launcher on Windows; the real interpreter is its child.
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child.kill('SIGKILL');
  }

  function run(cmd, args, { cwd, onLine } = {}) {
    checkCancelled();
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { cwd, windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' } });
      if (job) job.child = child;
      let tail = '';
      let buffered = '';
      child.stdout.on('data', (d) => {
        buffered += d;
        const lines = buffered.split(/\r?\n/);
        buffered = lines.pop();
        for (const line of lines) if (onLine) onLine(line);
      });
      child.stderr.on('data', (d) => { tail = (tail + d).slice(-2000); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (job && job.abort.signal.aborted) reject(new Error('cancelled'));
        else if (code === 0) resolve();
        else reject(new Error(tail.trim().split(/\r?\n/).pop() || `${path.basename(cmd)} exited with ${code}`));
      });
    });
  }

  async function works(cmd, args) {
    try { await run(cmd, args); return true; } catch (err) {
      if (err.message === 'cancelled') throw err;
      return false;
    }
  }

  async function installRuntime() {
    onProgress({ msg: 'Installing PyTorch (several GB, first time only)…' });
    await fs.rm(envStamp, { force: true });
    await fs.rm(envDir, { recursive: true, force: true });
    const which = await build();
    // PyPI's own macOS wheel is the right one there; the per-GPU indexes are Windows and Linux.
    const index = process.platform === 'darwin' ? [] : ['--index-url', `https://download.pytorch.org/whl/${which}`];
    if (await works('uv', ['venv', '--python', '3.12', envDir])) {
      await run('uv', ['pip', 'install', '--python', python, TORCH, ...index]);
      await run('uv', ['pip', 'install', '--python', python, NUMPY]);
    } else {
      await fs.rm(envDir, { recursive: true, force: true });
      const probe = ['-c', 'import sys; sys.exit(not ((3, 10) <= sys.version_info[:2] <= (3, 13)))'];
      const candidates = process.platform === 'win32'
        ? [['py', '-3.12'], ['py', '-3.13'], ['py', '-3.11'], ['python']] : [['python3.12'], ['python3']];
      let found = null;
      for (const [cmd, ...pre] of candidates) {
        if (await works(cmd, [...pre, ...probe])) { found = [cmd, pre]; break; }
      }
      if (!found) throw new Error('Stem splitting needs Python 3.10 to 3.13. Install it from python.org, then try again.');
      await run(found[0], [...found[1], '-m', 'venv', envDir]);
      await run(python, ['-m', 'pip', 'install', TORCH, ...index]);
      await run(python, ['-m', 'pip', 'install', NUMPY]);
    }
    await fs.writeFile(envStamp, JSON.stringify({ torch: TORCH, build: which }));
  }

  async function download(url, dest, { bytes, sha256, label }) {
    const part = `${dest}.part`;
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const res = await fetch(url, { signal: job.abort.signal });
    if (!res.ok || !res.body) throw new Error(`${label}: download failed (${res.status})`);
    const hash = createHash('sha256');
    let done = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        hash.update(chunk);
        done += chunk.length;
        onProgress({ msg: `Downloading ${label}…`, done, total: bytes || 0 });
        cb(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(part), { signal: job.abort.signal });
      if (sha256 && hash.digest('hex') !== sha256) throw new Error(`${label}: the download is damaged, try again`);
      await fs.rename(part, dest);
    } catch (err) {
      await fs.rm(part, { force: true });
      throw err;
    }
  }

  async function setup(model) {
    await fs.mkdir(baseDir, { recursive: true });
    if (!await envReady()) await installRuntime();
    if (!await exists(path.join(codeDir, 'deformer', '__init__.py'))) {
      const archive = path.join(baseDir, 'deformer-code.tar.gz');
      await download(CODE_URL, archive, { label: 'DeFormer code' });
      // Relative name: some tar builds read "C:" as a remote host.
      // Unpack aside and move into place, so an interrupted unpack never looks installed.
      const unpack = path.join(baseDir, 'unpack');
      await fs.rm(unpack, { recursive: true, force: true });
      await fs.mkdir(unpack);
      await run('tar', ['-xzf', `../${path.basename(archive)}`], { cwd: unpack });
      await fs.rm(codeDir, { recursive: true, force: true });
      await fs.rename(path.join(unpack, path.basename(codeDir)), codeDir);
      await fs.rm(unpack, { recursive: true, force: true });
      await fs.rm(archive, { force: true });
    }
    if (!await exists(weightsPath(model))) {
      const m = MODELS[model];
      await download(`https://huggingface.co/facebook/DeFormer/resolve/${HF_REV}/${m.file}`, weightsPath(model),
        { ...m, label: 'the DeFormer model' });
    }
  }

  async function readStem(file) {
    const raw = await fs.readFile(file);
    const all = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    const half = all.length / 2;
    return [all.subarray(0, half), all.subarray(half)];
  }

  async function split({ path: samplePath, channels, model, allowSetup }) {
    if (job) throw new Error('a split is already running');
    const pick = MODELS[model] ? model : 'm';
    const left = channels && channels[0];
    if (!left || !left.length) throw new Error('empty audio');
    if (left.length > MAX_SECONDS * STEM_RATE) throw new Error(`stem splitting is limited to ${MAX_SECONDS} seconds at a time`);
    const right = channels[1] && channels[1].length === left.length ? channels[1] : left;
    job = { child: null, abort: new AbortController() };
    try {
      if (!(await status(pick)).ready) {
        if (!allowSetup) throw new Error('setup needed');
        await setup(pick);
      }
      results = null;
      await fs.rm(workDir, { recursive: true, force: true });
      await fs.mkdir(workDir, { recursive: true });
      const input = path.join(workDir, 'mix.f32');
      const bytes = (ch) => Buffer.from(ch.buffer, ch.byteOffset, ch.byteLength);
      await fs.writeFile(input, Buffer.concat([bytes(left), bytes(right)]));

      let names = null;
      let device = '';
      let failure = '';
      const onLine = (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.type === 'status') onProgress({ msg: msg.msg });
        else if (msg.type === 'device') device = msg.device;
        else if (msg.type === 'progress') onProgress({ msg: `Splitting stems${device === 'cpu' ? ' on the CPU (slow)' : ''}…`, done: msg.done, total: msg.total });
        else if (msg.type === 'done') names = msg.stems;
        else if (msg.type === 'error') failure = msg.error;
      };
      try {
        await run(python, [RUNNER, '--code', codeDir, '--ckpt', weightsPath(pick), '--input', input, '--out', workDir], { onLine });
      } catch (err) {
        if (err.message !== 'cancelled' && /out of memory|OUT_OF_DEVICE_MEMORY/i.test(failure)) {
          throw new Error(pick === 'm' ? 'the GPU ran out of memory. Try the Fast model' : 'the GPU ran out of memory');
        }
        throw err.message === 'cancelled' || !failure ? err : new Error(failure);
      }
      if (!names) throw new Error('the model finished without writing stems');

      const stems = [];
      for (const name of names) {
        if (!/^[a-z_]+$/.test(name)) throw new Error('unexpected stem name');
        const pcm = await readStem(path.join(workDir, `${name}.f32`));
        const SE = globalThis.SectionEditor;
        await fs.writeFile(path.join(workDir, `${name}.wav`), SE.encodeWav(pcm, STEM_RATE));
        stems.push({ name, db: levelDb(pcm), peaks: SE.peakEnvelope(SE.mixDown(pcm)) });
      }
      results = { path: samplePath, stems: markSilent(stems) };
      return { path: samplePath, device, stems };
    } catch (err) {
      // An aborted download fails with its own error.
      throw job.abort.signal.aborted ? new Error('cancelled') : err;
    } finally {
      job = null;
      onProgress(null);
    }
  }

  function known(name) {
    if (!results || !results.stems.some((s) => s.name === name)) throw new Error('unknown stem');
    return name;
  }

  return {
    status,
    split,
    cancel() {
      if (!job) return;
      job.abort.abort();
      kill(job.child);
    },
    source: () => results && results.path,
    readWav: (name) => fs.readFile(path.join(workDir, `${known(name)}.wav`)),
    readChannels: (name) => readStem(path.join(workDir, `${known(name)}.f32`)),
    async dispose() {
      this.cancel();
      results = null;
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

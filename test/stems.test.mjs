import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStemSplitter, levelDb, markSilent, torchBuild } from '../src/main/stems/stems.js';

test('the PyTorch build follows the GPU', () => {
  assert.equal(torchBuild([0x8086, 0x10de]), 'cu132');
  assert.equal(torchBuild([0x8086]), 'xpu');
  assert.equal(torchBuild([0x1002]), 'cpu');
  assert.equal(torchBuild([]), 'cpu');
});

test('stems far below the loudest one count as silent', () => {
  const stems = markSilent([{ name: 'drums', db: -16 }, { name: 'vocals', db: -27 }, { name: 'piano', db: -62 }]);
  assert.deepEqual(stems.map((s) => s.silent), [false, false, true]);
  assert.ok(markSilent([{ db: -80 }, { db: -90 }]).every((s) => s.silent));
  assert.ok(Math.abs(levelDb([new Float32Array(100).fill(0.1)]) + 20) < 0.01);
});

test('nothing downloads until setup is allowed, and bad input is refused', async (t) => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'atomica-stems-test-'));
  const splitter = createStemSplitter({ baseDir, vendorIds: async () => [], onProgress: () => {} });
  t.after(async () => { await splitter.dispose(); await fs.rm(baseDir, { recursive: true, force: true }); });
  const status = await splitter.status('m');
  assert.equal(status.ready, false);
  assert.equal(status.needsRuntime, true);
  assert.ok(status.modelBytes > 6e8);
  await assert.rejects(splitter.split({ path: 'x', channels: [new Float32Array(10)], model: 'm' }), /setup needed/);
  assert.deepEqual(await fs.readdir(baseDir), []);
  await assert.rejects(splitter.split({ path: 'x', channels: [], model: 'm' }), /empty audio/);
  await assert.rejects(splitter.split({ path: 'x', channels: [new Float32Array(44100 * 121)] }), /limited to 120 seconds/);
  assert.throws(() => splitter.readWav('../secret'), /unknown stem/);
});

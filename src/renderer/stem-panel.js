// The editor's stem splitter: run DeFormer on the open sample, audition the stems, save the keepers.
// Classic script. It uses app.js's globals ($, api, dataset, audioCtx…), so app.js calls init().
const StemPanel = (() => {
  const RATE = 44100; // DeFormer's sample rate
  const LABELS = {
    ac_guitar: 'Acoustic guitar', e_guitar: 'Electric guitar', pitched_perc: 'Pitched perc', sfx: 'SFX',
  };
  let busy = false;
  let cancelled = false; // set by Cancel, which can come before the main process has a job
  let result = null; // { path, device, stems }
  let checked = new Set();
  let buffers = new Map();
  let playing = []; // source nodes
  let gain = null; // the sample's own volume
  let playToken = 0;

  const label = (name) => LABELS[name] || name[0].toUpperCase() + name.slice(1);

  function stop() {
    playToken++;
    for (const src of playing) {
      src.onended = null;
      try { src.stop(); } catch { /* already stopped */ }
      src.disconnect();
    }
    playing = [];
    if (gain) { gain.disconnect(); gain = null; }
    for (const row of $('stemRows').children) row.classList.remove('playing');
  }

  async function play(names) {
    if (!names.length) return;
    stopAudio(); // also stops the stems that are playing
    const token = playToken;
    ensureAudio();
    try {
      const bufs = await Promise.all(names.map(async (name) => {
        if (!buffers.has(name)) {
          const bytes = await api.stemsRead(name);
          const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          buffers.set(name, await audioCtx.decodeAudioData(ab));
        }
        return buffers.get(name);
      }));
      if (token !== playToken) return;
      gain = audioCtx.createGain();
      syncVolume();
      gain.connect(masterGain);
      const at = audioCtx.currentTime + 0.03; // one start time keeps the stems in sync
      playing = bufs.map((buffer) => {
        const src = audioCtx.createBufferSource();
        src.buffer = buffer;
        src.loop = $('seLoop').checked;
        src.connect(gain);
        src.start(at);
        return src;
      });
      playing[0].onended = () => { if (token === playToken) stop(); };
      for (const row of $('stemRows').children) row.classList.toggle('playing', names.includes(row.dataset.stem));
    } catch (e) {
      showNotice({ msg: `Can't play the stems: ${e.message}` });
    }
  }

  function syncVolume() {
    const idx = result ? dataset.paths.indexOf(result.path) : -1;
    if (gain && idx >= 0) gain.gain.value = sampleVolume(idx);
  }

  function drawPeaks(canvas, peaks) {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const g = canvas.getContext('2d');
    g.scale(dpr, dpr);
    g.fillStyle = '#e6b45e';
    const step = w / peaks.length;
    for (let i = 0; i < peaks.length; i++) {
      const bar = Math.max(1, (peaks[i] / 255) * h);
      g.fillRect(i * step, (h - bar) / 2, Math.max(1, step - 1), bar);
    }
  }

  function syncButtons() {
    $('seStems').textContent = busy ? 'Cancel split' : 'Split stems';
    $('seStemRange').disabled = busy;
    $('seStemModel').disabled = busy;
    $('stemPlay').disabled = busy || !checked.size;
    $('stemSave').disabled = busy || !checked.size;
  }

  function render() {
    const rows = $('stemRows');
    rows.replaceChildren();
    for (const stem of result ? result.stems : []) {
      const row = document.createElement('div');
      row.className = 'stem-row';
      row.dataset.stem = stem.name;
      row.classList.toggle('silent', stem.silent);
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = checked.has(stem.name);
      box.setAttribute('aria-label', label(stem.name));
      box.addEventListener('change', () => {
        if (box.checked) checked.add(stem.name);
        else checked.delete(stem.name);
        syncButtons();
      });
      const solo = document.createElement('button');
      solo.type = 'button';
      solo.className = 'stem-solo';
      solo.textContent = '▶';
      solo.title = `Play only ${label(stem.name)}`;
      solo.addEventListener('click', () => play([stem.name]));
      const name = document.createElement('span');
      name.className = 'stem-name';
      name.textContent = label(stem.name);
      if (stem.silent) row.title = 'Nothing much found for this instrument';
      const wave = document.createElement('canvas');
      row.append(box, solo, name, wave);
      rows.append(row);
      drawPeaks(wave, stem.peaks);
    }
    syncButtons();
  }

  // Show the panel only for the sample it belongs to.
  function sync(path) {
    const show = !!(path && result && result.path === path);
    const was = !$('stemPanel').hidden;
    $('stemPanel').hidden = !show;
    if (show && !was) render();
    if (!show && was) stop();
    syncButtons();
  }

  // The chosen range as 44.1 kHz stereo, which is what the model takes.
  async function clip(path, sec) {
    const idx = dataset.paths.indexOf(path); // the library can reorder while a dialog is open
    if (idx < 0) throw new Error('the sample left the library');
    const buf = await loadAudioBuffer(idx);
    const range = sec ? SectionEditor.frameRange(sec.start, sec.end, buf.length) : { startFrame: 0, endFrame: buf.length };
    const frames = Math.max(1, Math.round(((range.endFrame - range.startFrame) / buf.sampleRate) * RATE));
    const off = new OfflineAudioContext(2, frames, RATE);
    const src = off.createBufferSource();
    src.buffer = buf;
    src.connect(off.destination);
    src.start(0, range.startFrame / buf.sampleRate);
    const out = await off.startRendering();
    return [out.getChannelData(0), out.getChannelData(1)];
  }

  async function confirmSetup(status) {
    const model = `${Math.round(status.modelBytes / 1e6)} MB model`;
    const parts = status.needsRuntime ? `PyTorch (several GB on disk)${status.modelBytes ? ` and a ${model}` : ''}` : `a ${model}`;
    const ok = await askName({
      title: `Stem splitting uses DeFormer by Meta, licensed CC BY-NC 4.0 (non-commercial use only). `
        + `The first run downloads ${parts}. Your samples stay on this computer.`,
      confirmLabel: 'Download',
      hideInput: true,
    });
    return ok != null;
  }

  async function split() {
    if (busy) { cancelled = true; api.stemsCancel(); return; }
    const path = sectionEditPath;
    if (!dataset || !path || !dataset.paths.includes(path)) return;
    const model = $('seStemModel').value;
    const sec = $('seStemRange').value === 'section' ? { ...ensureSection(path) } : null;
    const checkCancelled = () => { if (cancelled) throw new Error('cancelled'); };
    busy = true;
    cancelled = false;
    syncButtons();
    try {
      const status = await api.stemsStatus(model);
      if (!status.ready && !await confirmSetup(status)) return;
      checkCancelled();
      const channels = await clip(path, sec);
      checkCancelled();
      stop();
      result = null; // the main process drops the previous stems when a split starts
      $('stemPanel').hidden = true;
      const next = await api.stemsSplit({ path, channels, model, allowSetup: true });
      result = next;
      buffers = new Map();
      checked = new Set(result.stems.filter((s) => !s.silent).map((s) => s.name));
      $('stemInfo').textContent = `${checked.size} of ${result.stems.length} instruments found · DeFormer by Meta, CC BY-NC 4.0`;
      $('stemPanel').hidden = true; // force a fresh render
    } catch (e) {
      const msg = String(e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      showNotice({ msg: msg === 'cancelled' ? 'Stem split cancelled.' : `Couldn't split the stems: ${msg}` });
    } finally {
      busy = false;
      syncSectionChrome();
    }
  }

  async function save() {
    if (busy || !result || !checked.size) return;
    const names = result.stems.map((s) => s.name).filter((n) => checked.has(n));
    busy = true;
    syncButtons();
    try {
      await flushVolumeSave(); // the stems inherit the sample's volume
      const { saved, error } = await api.stemsSave(names);
      const done = `Saved ${saved.length} ${saved.length === 1 ? 'stem' : 'stems'} beside the original: ${saved.map((s) => s.file).join(', ')}`;
      if (error) {
        // Leave only the unsaved ones checked, so saving again makes no duplicates.
        for (const s of saved) checked.delete(s.stem);
        render();
      }
      if (!error) showNotice({ msg: done });
      else showNotice({ msg: `Couldn't save every stem: ${error}.${saved.length ? ` ${done}` : ''}` });
    } catch (e) {
      showNotice({ msg: `Couldn't save the stems: ${e.message}` });
    } finally {
      busy = false;
      syncButtons();
    }
  }

  function init() {
    $('seStems').addEventListener('click', split);
    $('stemPlay').addEventListener('click', () => play([...checked]));
    $('stemStop').addEventListener('click', stop);
    $('stemSave').addEventListener('click', save);
    $('stemClose').addEventListener('click', () => { stop(); result = null; $('stemPanel').hidden = true; });
    api.onStemsProgress((p) => {
      if (!p) { showProgress({ phase: 'idle' }); return; }
      showProgress({ phase: 'stems', done: p.done || 0, total: p.total || 0, msg: p.msg });
    });
    window.addEventListener('resize', () => { if (!$('stemPanel').hidden) render(); });
  }

  return { init, sync, stop, syncVolume };
})();

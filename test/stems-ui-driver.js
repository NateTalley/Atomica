(async () => {
  const waitFor = async (fn, ms, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    const notice = document.getElementById('notice');
    throw new Error(`timeout ${label}: notice=${notice.hidden ? '' : notice.textContent}`);
  };
  const el = (id) => document.getElementById(id);
  const steps = [];

  await waitFor(() => dataset && dataset.n >= 4, 8000, 'dataset');
  const idx = dataset.names.indexOf('c_gamma.wav');
  await openSectionEditor(idx);
  el('seStemModel').value = 's';
  const t0 = Date.now();
  el('seStems').click();
  if ((await window.atomica.stemsStatus('s')).ready === false) await waitFor(() => !el('nameDialog').hidden, 10000, 'start');
  if (!el('nameDialog').hidden) {
    const title = el('nameDialogTitle').textContent;
    if (!title.includes('non-commercial')) throw new Error('license note missing: ' + title);
    el('nameDialogOk').click();
    steps.push('asked before downloading');
  }
  if (el('seStems').textContent !== 'Cancel split') throw new Error('no cancel button');

  // Cancel before the main process has started anything.
  if (!steps.length) {
    el('seStems').click();
    await waitFor(() => el('seStems').textContent === 'Split stems', 20000, 'early cancel');
    if (!el('stemPanel').hidden) throw new Error('an early cancel still split');
    steps.push('early cancel works');
    el('seStems').click();
  }

  // Cancel once the model is running, then split for real.
  await waitFor(() => /^Splitting/.test(el('progressText').textContent) && !el('progressWrap').hidden, 900000, 'model start');
  el('seStems').click();
  await waitFor(() => el('seStems').textContent === 'Split stems', 10000, 'cancel');
  if (!el('stemPanel').hidden) throw new Error('a cancelled split still showed stems');
  steps.push('cancel stops the model');

  const t1 = Date.now();
  el('seStems').click();
  await waitFor(() => !el('stemPanel').hidden, 180000, 'split');
  const splitSeconds = (Date.now() - t1) / 1000;
  const rows = [...document.querySelectorAll('.stem-row')];
  if (rows.length !== 12) throw new Error('rows ' + rows.length);
  const on = rows.filter((r) => r.querySelector('input').checked).map((r) => r.dataset.stem);
  if (!on.length) throw new Error('no stem was found');
  steps.push('twelve stems listed');

  rows.find((r) => r.dataset.stem === on[0]).querySelector('.stem-solo').click();
  await waitFor(() => document.querySelectorAll('.stem-row.playing').length === 1, 8000, 'solo');
  await setSampleVolumes([dataset.paths[idx]], 0.5);
  el('stemPlay').click();
  await waitFor(() => document.querySelectorAll('.stem-row.playing').length === on.length, 8000, 'play checked');
  await startPlayback(idx, 0);
  if (document.querySelector('.stem-row.playing')) throw new Error('stems kept playing under the sample');
  stopAudio();
  steps.push('solo, play checked, and the sample take turns');

  const before = dataset.n;
  const originalBytes = (await window.atomica.readAudio(dataset.paths[idx])).byteLength;
  el('stemSave').click();
  await waitFor(() => dataset.n === before + on.length, 20000, 'save');
  const wanted = `c_gamma (${on[0].replace(/_/g, ' ')}).wav`;
  if (!dataset.names.includes(wanted)) throw new Error('missing ' + wanted);
  if (Math.abs(sampleVolume(dataset.names.indexOf(wanted)) - 0.5) > 0.01) throw new Error('the stem lost the sample volume');
  const after = (await window.atomica.readAudio(dataset.paths[dataset.names.indexOf('c_gamma.wav')])).byteLength;
  if (after !== originalBytes) throw new Error('the original changed');
  steps.push('save checked adds the stems and keeps the original');
  return { ok: true, steps, on, splitSeconds, totalSeconds: (Date.now() - t0) / 1000 };
})()

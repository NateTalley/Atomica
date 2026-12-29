'use strict';

const $ = (id) => document.getElementById(id);
const api = window.atomica;

const FEATURES = [
  ['brightness', 'Brightness'],
  ['pitch', 'Pitch'],
  ['loudness', 'Loudness'],
  ['duration', 'Duration'],
  ['attack', 'Attack'],
  ['noisiness', 'Noisiness'],
  ['flux', 'Movement'],
  ['rolloff', 'Rolloff'],
];
const WEIGHT_KEYS = [
  ['embedding', 'AI timbre (CLAP)'],
  ['mfcc', 'Timbre (MFCC)'],
  ['brightness', 'Brightness'],
  ['pitch', 'Pitch'],
  ['loudness', 'Loudness'],
  ['duration', 'Duration'],
  ['attack', 'Attack'],
  ['noisiness', 'Noisiness'],
];

let dataset = null;          // {n, paths, names, folders, hasEmb, features, peaks, categories, genres, kinds, bpms, volumes}
let params = null;
let starmap = null;
let simPositions = null;     // last similarity layout from main
let filterText = '';
let filterKind = new Set();
let filterInstr = new Set();
let filterGenre = new Set();
let libraryRoots = [];
let folderPrefix = '';
const expandedDirs = new Set();
const seenRoots = new Set();
let focusPath = null;
let playingIdx = -1;
let listSort = { key: 'name', dir: 1 };
let listShuffled = false;     // dice button: keep the current order random until re-sorted
let listFiltered = [];
let playlists = [];
let activePlaylistId = null;   // when set, list/map shows only this playlist's samples
let playlistPlayQueue = null;  // array of sample indices for sequential playlist playback
let playlistPlayPos = -1;
let playlistPathSets = new Map(); // pl.id -> Set of paths, rebuilt when dataset or playlists change
let editingIdx = -1;           // dataset index whose row has its tag editor open (-1 = none)
let selectedPaths = new Set(); // checked list rows, keyed by sample path
let libraryPaths = new Set(); // paths in the current dataset; reused by affectedPaths
let selectAnchor = null;       // path of the last checkbox click, for shift-click range
let pendingVolumes = new Map(); // path -> level while a volume save is in flight
let sectionByPath = new Map(); // applied library boundaries: path -> { start, end, loop, rate }
let sectionDraft = null;       // editor copy; the library keeps sectionByPath until the user applies it
let sectionDraftDirty = false;
let sectionEditPath = null;    // sample whose section editor is open
let excludedPaths = new Set(); // hidden from the library; files stay on disk
let auditionMode = null;       // 'section' plays the selection once when loop is off
let sectionDrag = null;
let sectionSaving = false;
let tagVocab = { instruments: [], genres: [], kinds: ['oneshot', 'loop'] };
let osDragPath = null;         // sample path of the current OS drag-out (drop into DAW or onto a playlist)
const PEAK_BINS = 128;
const LIST_ROW_H = 36;
const LIST_WAVE_W = 124;
const LIST_WAVE_H = 28;

// ------------------------------------------------------------ init

async function init() {
  starmap = new Starmap($('map'), {
    onHover: handleHover,
    onClick: handleClick,
    onDragStart: (i) => {
      osDragPath = dataset.paths[i];
      api.startDrag(osDragPath);
    },
    onRightClick: (i, x, y) => showContextMenu(i, x, y),
  });

  const st = await api.getState();
  params = st.params || {};
  if (params.maxDurationOn == null) params.maxDurationOn = true;
  if (!Number.isFinite(Number(params.maxDuration)) || Number(params.maxDuration) <= 0) params.maxDuration = 59;
  playlists = st.playlists || [];
  excludedPaths = new Set(st.excluded || []);
  if (st.sections) {
    for (const [p, sec] of Object.entries(st.sections)) {
      const clean = SectionEditor.normalizeSection(sec);
      if (clean) sectionByPath.set(p, clean);
    }
  }
  try { tagVocab = await api.tagsVocab(); } catch { /* keep defaults */ }
  $('useEmb').checked = st.useEmbeddings;
  renderFolders(st.folders);
  renderExcluded();
  renderPlaylists();
  buildControls();
  syncControls();
  setView(params.view || 'list', true);

  api.onDataset((ds) => { applyDataset(ds, false); });
  api.onPositions(({ positions }) => {
    simPositions = new Float32Array(positions.buffer || positions);
    if (params.mode === 'similarity') starmap.setPositions(simPositions, true);
  });
  api.onProgress(showProgress);
  api.onNotice(showNotice);

  // Escape leaves the editor or an open row editor before it stops playback.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('nameDialog').hidden) return;
    if ($('settingsPop') && !$('settingsPop').hidden) {
      $('settingsPop').hidden = true;
      $('settingsBtn').classList.remove('open');
      $('settingsBtn').setAttribute('aria-expanded', 'false');
      return;
    }
    if (editingIdx >= 0) closeRowEditor();
    else if (params && params.view === 'editor') setView('list');
    else stopAudio();
  });

  if (st.sampleCount) {
    const ds = await api.requestDataset();
    applyDataset(ds, true);
  } else {
    $('empty').hidden = false;
    renderTagFilters();
  }
}

function applyDataset(ds, computeIfNeeded) {
  if (ds && ds.n && !ds.volumes) ds.volumes = new Array(ds.n).fill(1);
  if (ds && ds.paths && pendingVolumes.size) {
    for (let i = 0; i < ds.n; i++) {
      if (pendingVolumes.has(ds.paths[i])) ds.volumes[i] = pendingVolumes.get(ds.paths[i]);
    }
  }
  if (ds && ds.paths) {
    const have = new Set(ds.paths);
    libraryPaths = have;
    for (const p of [...selectedPaths]) if (!have.has(p)) selectedPaths.delete(p);
    if (selectAnchor && !have.has(selectAnchor)) selectAnchor = null;
    if (Array.isArray(ds.excluded)) {
      excludedPaths = new Set(ds.excluded);
      renderExcluded();
    }
    if (sectionEditPath && !have.has(sectionEditPath) && !sectionSaving) {
      sectionDraft = null;
      sectionDraftDirty = false;
      sectionEditPath = null;
    }
    for (const p of [...sectionByPath.keys()]) {
      if (!have.has(p) && !excludedPaths.has(p) && p !== sectionEditPath) sectionByPath.delete(p);
    }
  } else {
    libraryPaths = new Set();
  }
  dataset = ds;
  if (dataset && dataset.peaks && !(dataset.peaks instanceof Uint8Array)) {
    dataset.peaks = new Uint8Array(dataset.peaks);
  }
  rebuildFolderColors();
  rebuildTagColors();
  rebuildPlaylistPathSets();
  renderTagFilters();
  renderExplorer();
  syncNowPlaying();
  $('empty').hidden = ds.n > 0;
  starmap.setData(ds.n);
  restyle();
  updateStatus();
  refreshList(true);
  syncSectionChrome();
  if (!ds.n) return;
  if (params.mode === 'axes') {
    starmap.setPositions(axesPositions(), false);
    starmap.fit();
  } else if (simPositions && simPositions.length === ds.n * 2) {
    starmap.setPositions(simPositions, false);
    starmap.fit();
  } else if (computeIfNeeded) {
    api.computeLayout(params); // cached library, no layout yet
  }
}

// ------------------------------------------------------------ controls

function buildControls() {
  const wDiv = $('weights');
  for (const [key, label] of WEIGHT_KEYS) {
    const row = document.createElement('div');
    row.className = 'wrow';
    row.innerHTML = `${label} <span class="val" id="wv_${key}"></span>
      <input type="range" id="w_${key}" min="0" max="2" step="0.05">`;
    wDiv.appendChild(row);
    const input = row.querySelector('input');
    input.addEventListener('input', () => {
      params.weights[key] = parseFloat(input.value);
      $(`wv_${key}`).textContent = input.value;
      persistParams();
    });
  }

  for (const sel of [$('axisX'), $('axisY')]) {
    for (const [key, label] of FEATURES) {
      const o = document.createElement('option');
      o.value = key;
      o.textContent = label;
      sel.appendChild(o);
    }
  }
  const cb = $('colorBy');
  cb.innerHTML = '<option value="folder">Folder</option><option value="kind">One-shot / Loop</option><option value="instrument">Instrument</option><option value="genre">Genre</option>';
  for (const [key, label] of FEATURES) {
    const o = document.createElement('option');
    o.value = key;
    o.textContent = label;
    cb.appendChild(o);
  }

  $('tabSim').addEventListener('click', () => setMode('similarity'));
  $('tabAxes').addEventListener('click', () => setMode('axes'));
  $('method').addEventListener('change', () => { params.method = $('method').value; persistParams(); });
  $('nNeighbors').addEventListener('input', () => {
    params.nNeighbors = parseInt($('nNeighbors').value, 10);
    $('nNeighborsVal').textContent = params.nNeighbors;
    persistParams();
  });
  $('minDist').addEventListener('input', () => {
    params.minDist = parseFloat($('minDist').value);
    $('minDistVal').textContent = params.minDist.toFixed(2);
    persistParams();
  });
  $('applyMap').addEventListener('click', () => { if (dataset && dataset.n) api.computeLayout(params); });

  $('axisX').addEventListener('change', () => { params.axes.x = $('axisX').value; persistParams(); axesRefresh(); });
  $('axisY').addEventListener('change', () => { params.axes.y = $('axisY').value; persistParams(); axesRefresh(); });
  $('colorBy').addEventListener('change', () => { params.colorBy = $('colorBy').value; persistParams(); restyle(); });
  $('sizeBy').addEventListener('change', () => { params.sizeBy = $('sizeBy').value; persistParams(); restyle(); });
  $('volume').addEventListener('input', () => {
    params.volume = parseInt($('volume').value, 10) / 100;
    $('volumeVal').textContent = `${$('volume').value}%`;
    if (masterGain && audioCtx) masterGain.gain.setValueAtTime(params.volume, audioCtx.currentTime);
    persistParams();
  });
  $('search').addEventListener('input', () => { filterText = $('search').value.toLowerCase(); restyle(); refreshList(true); updateStatus(); });
  $('maxDurOn').addEventListener('change', () => {
    params.maxDurationOn = $('maxDurOn').checked;
    persistParams();
    restyle();
    refreshList(true);
    updateStatus();
  });
  $('maxDur').addEventListener('change', () => {
    const n = Math.round(Number($('maxDur').value));
    params.maxDuration = Number.isFinite(n) ? Math.min(3600, Math.max(1, n)) : 59;
    $('maxDur').value = String(params.maxDuration);
    persistParams();
    restyle();
    refreshList(true);
    updateStatus();
  });
  $('clearFilters').addEventListener('click', () => {
    filterKind.clear();
    filterInstr.clear();
    filterGenre.clear();
    renderTagFilters();
    restyle();
    refreshList(true);
    updateStatus();
  });
  bindTagFilters();
  bindSettings();
  $('exploreBanner').addEventListener('click', () => setView('map'));
  $('tagScrollUp').addEventListener('click', () => scrollTagCols(-36));
  $('tagScrollDown').addEventListener('click', () => scrollTagCols(36));
  $('npPlay').addEventListener('click', () => {
    const idx = focusIndex();
    if (idx < 0) return;
    if (playingIdx === idx && paused) {
      pauseTransport();
      return;
    }
    if (playingIdx === idx && (currentSource || playPending)) return;
    startPlayback(idx, 0);
  });
  $('npPause').addEventListener('click', () => pauseTransport());
  bindNowPlayingWave();

  $('addFolder').addEventListener('click', async () => renderFolders(await api.pickFolder()));
  $('rescanBtn').addEventListener('click', () => api.rescan());
  $('useEmb').addEventListener('change', () => api.setEmbeddings($('useEmb').checked));
  bindFileMenu();

  $('viewList').addEventListener('click', () => setView('list'));
  $('viewEditor').addEventListener('click', () => setView('editor'));
  $('viewShuffle').addEventListener('click', (e) => {
    e.stopPropagation();
    listShuffled = true;
    for (const el of $('listHead').querySelectorAll('span')) el.classList.remove('sort-active');
    refreshList(true);
  });
  $('listSelectAll').addEventListener('click', onHeaderCheckClick);
  $('listHead').addEventListener('click', (e) => {
    const key = e.target.dataset && e.target.dataset.sort;
    if (!key || key === 'waveform') return;
    listShuffled = false;
    if (listSort.key === key) listSort.dir *= -1;
    else { listSort.key = key; listSort.dir = 1; }
    for (const el of $('listHead').querySelectorAll('span')) {
      el.classList.toggle('sort-active', el.dataset.sort === listSort.key);
    }
    refreshList(true);
  });
  $('listScroll').addEventListener('scroll', () => renderListWindow());
  window.addEventListener('resize', () => {
    if (params && params.view === 'list') renderListWindow();
    if (sectionEditPath) drawSectionWave();
  });
  bindListPointer();
  bindSectionEditor();
  bindPlaylistControls();
  bindContextMenu();
}

function syncControls() {
  $('method').value = params.method;
  $('nNeighbors').value = params.nNeighbors;
  $('nNeighborsVal').textContent = params.nNeighbors;
  $('minDist').value = params.minDist;
  $('minDistVal').textContent = Number(params.minDist).toFixed(2);
  for (const [key] of WEIGHT_KEYS) {
    $(`w_${key}`).value = params.weights[key] ?? 0.3;
    $(`wv_${key}`).textContent = (params.weights[key] ?? 0.3).toFixed(2);
  }
  $('axisX').value = params.axes.x;
  $('axisY').value = params.axes.y;
  $('colorBy').value = params.colorBy;
  $('sizeBy').value = params.sizeBy;
  const vol = params.volume == null ? 0.9 : params.volume;
  $('volume').value = Math.round(vol * 100);
  $('volumeVal').textContent = `${Math.round(vol * 100)}%`;
  $('maxDurOn').checked = params.maxDurationOn !== false;
  const maxSec = Number(params.maxDuration);
  $('maxDur').value = String(Number.isFinite(maxSec) && maxSec > 0 ? maxSec : 59);
  setMode(params.mode, true);
}

let viewChange = null;

function highlightedEditorPath() {
  if (!dataset || !dataset.paths) return null;
  const playingPath = playingIdx >= 0 && playingIdx < dataset.n ? dataset.paths[playingIdx] : null;
  const path = ListControls.editorTarget({
    playingPath,
    anchorPath: selectAnchor,
    anchorSelected: !!(selectAnchor && selectedPaths.has(selectAnchor)),
  });
  return path && dataset.paths.includes(path) ? path : null;
}

async function setView(view, initial = false) {
  const next = view === 'list' || view === 'editor' ? view : 'map';
  if (!initial && params && params.view === 'editor' && next !== 'editor') {
    if (viewChange) return viewChange;
    viewChange = (async () => {
      try {
        await confirmBoundaries();
        sectionDraft = null;
        sectionDraftDirty = false;
        sectionEditPath = null;
        applyView(next, false);
      } finally {
        viewChange = null;
      }
    })();
    return viewChange;
  }
  if (next === 'editor' && !sectionEditPath && !initial) {
    const path = highlightedEditorPath();
    if (path) {
      sectionEditPath = path;
      loadDraft(path);
    }
  }
  applyView(next, initial);
}

function applyView(view, initial) {
  params.view = view === 'list' || view === 'editor' ? view : 'map';
  const more = $('seMoreMenu');
  if (more && params.view !== 'editor') more.hidden = true;
  $('viewList').classList.toggle('active', params.view === 'list');
  $('viewEditor').classList.toggle('active', params.view === 'editor');
  if (params.view !== 'list') closeRowEditor(false);
  $('map').hidden = params.view !== 'map';
  $('listWrap').hidden = params.view !== 'list';
  syncBrowseChrome();
  updateStatusHints();
  if (!initial) persistParams();
  if (params.view === 'map') {
    requestAnimationFrame(() => {
      starmap.dirty = true;
      starmap.fit();
    });
  } else if (params.view === 'list') {
    refreshList(true);
  }
  syncSectionChrome();
}

function syncBrowseChrome() {
  const view = params && params.view;
  const banner = $('exploreBanner');
  const band = $('tagBand');
  if (banner) banner.hidden = view !== 'list';
  if (band) band.hidden = view === 'editor';
  if (view === 'editor' && $('settingsPop') && !$('settingsPop').hidden) {
    $('settingsPop').hidden = true;
    $('settingsBtn').classList.remove('open');
    $('settingsBtn').setAttribute('aria-expanded', 'false');
  }
}

function updateStatusHints() {
  if (params.view === 'list') {
    $('statusRight').innerHTML = 'click&nbsp;=&nbsp;play / stop&nbsp;&nbsp;·&nbsp;&nbsp;double-click type&nbsp;=&nbsp;loop / one-shot&nbsp;&nbsp;·&nbsp;&nbsp;drag waveform&nbsp;=&nbsp;scrub&nbsp;&nbsp;·&nbsp;&nbsp;scissors&nbsp;=&nbsp;editor&nbsp;&nbsp;·&nbsp;&nbsp;drag row&nbsp;=&nbsp;drop into DAW';
  } else if (params.view === 'editor') {
    $('statusRight').innerHTML = 'drag waveform&nbsp;=&nbsp;region&nbsp;&nbsp;·&nbsp;&nbsp;pause / stop&nbsp;&nbsp;·&nbsp;&nbsp;leaving asks before the library uses the boundaries&nbsp;&nbsp;·&nbsp;&nbsp;save as new&nbsp;=&nbsp;keep the original';
  } else {
    $('statusRight').innerHTML = 'click&nbsp;=&nbsp;play / stop&nbsp;&nbsp;·&nbsp;&nbsp;drag star&nbsp;=&nbsp;drop into DAW&nbsp;&nbsp;·&nbsp;&nbsp;right-click&nbsp;=&nbsp;show in Explorer&nbsp;&nbsp;·&nbsp;&nbsp;wheel&nbsp;=&nbsp;zoom';
  }
}

function setMode(mode, initial = false) {
  params.mode = mode;
  $('tabSim').classList.toggle('active', mode === 'similarity');
  $('tabAxes').classList.toggle('active', mode === 'axes');
  $('simPanel').hidden = mode !== 'similarity';
  $('axesPanel').hidden = mode !== 'axes';
  if (!initial) persistParams();
  if (!dataset || !dataset.n) return;
  if (mode === 'axes') {
    starmap.setPositions(axesPositions(), !initial);
  } else if (simPositions && simPositions.length === dataset.n * 2) {
    starmap.setPositions(simPositions, !initial);
  } else {
    api.computeLayout(params);
  }
}

let persistTimer = null;
function persistParams() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => api.setParams(params), 400);
}

function bindFileMenu() {
  const btn = $('fileMenuBtn');
  const menu = $('fileMenu');
  const wrap = $('fileMenuWrap');
  const setOpen = (open) => {
    menu.hidden = !open;
    btn.classList.toggle('open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(menu.hidden);
  });
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !wrap.contains(e.target)) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.hidden) setOpen(false);
  });
}

function bindSettings() {
  const btn = $('settingsBtn');
  const pop = $('settingsPop');
  const setOpen = (open) => {
    pop.hidden = !open;
    btn.classList.toggle('open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(pop.hidden);
  });
  document.addEventListener('click', (e) => {
    if (!pop.hidden && !pop.contains(e.target) && e.target !== btn) setOpen(false);
  });
}

function renderFolders(folders) {
  libraryRoots = Array.isArray(folders) ? folders : [];
  const ul = $('folderList');
  ul.innerHTML = '';
  libraryRoots.forEach((f, i) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = f;
    name.title = f;
    const x = document.createElement('span');
    x.className = 'x';
    x.textContent = '✕';
    x.title = 'Remove folder';
    x.addEventListener('click', async () => renderFolders(await api.removeFolder(i)));
    li.append(name, x);
    ul.appendChild(li);
  });
  renderExplorer();
}

function normPath(p) {
  return String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

function baseName(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p || '');
}

function longestRoot(prefix) {
  let best = '';
  for (const root of libraryRoots) {
    const n = normPath(root);
    if ((prefix === n || prefix.startsWith(n + '/')) && n.length > best.length) best = n;
  }
  return best;
}

function buildForest() {
  const roots = libraryRoots.map((root) => ({
    name: baseName(root),
    path: normPath(root),
    count: 0,
    children: new Map(),
  }));
  if (!dataset) return roots;
  for (let i = 0; i < dataset.n; i++) {
    const original = String(dataset.paths[i]).replace(/[\\/]+/g, '/').replace(/\/+$/, '');
    const p = original.toLowerCase();
    let root = null;
    for (const candidate of roots) {
      if ((p === candidate.path || p.startsWith(candidate.path + '/'))
        && (!root || candidate.path.length > root.path.length)) root = candidate;
    }
    if (!root) continue;
    root.count++;
    if (p === root.path) continue;
    const parts = original.slice(root.path.length + 1).split('/');
    parts.pop();
    let node = root;
    let acc = root.path;
    for (const part of parts) {
      acc += '/' + part.toLowerCase();
      let child = node.children.get(acc);
      if (!child) {
        child = { name: part, path: acc, count: 0, children: new Map() };
        node.children.set(acc, child);
      }
      child.count++;
      node = child;
    }
  }
  return roots;
}

function selectFolder(prefix) {
  folderPrefix = prefix || '';
  if (folderPrefix) {
    const root = longestRoot(folderPrefix);
    if (root) {
      expandedDirs.add(root);
      let acc = root;
      const rest = folderPrefix.slice(root.length + 1);
      if (rest) {
        for (const part of rest.split('/')) {
          acc += '/' + part;
          expandedDirs.add(acc);
        }
      }
    }
  }
  renderExplorer();
  restyle();
  refreshList(true);
  updateStatus();
  if (params && params.view === 'map' && starmap) requestAnimationFrame(() => starmap.fit());
}

function renderTreeNode(node, depth) {
  const wrap = document.createElement('div');
  wrap.className = 'tree-node';
  const row = document.createElement('div');
  row.className = 'tree-row' + (folderPrefix === node.path ? ' on' : '');
  row.style.paddingLeft = `${depth * 14}px`;
  const twist = document.createElement('button');
  twist.type = 'button';
  twist.className = 'tree-twist';
  const hasKids = node.children.size > 0;
  twist.textContent = hasKids ? (expandedDirs.has(node.path) ? '▾' : '▸') : '';
  twist.disabled = !hasKids;
  twist.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!hasKids) return;
    if (expandedDirs.has(node.path)) expandedDirs.delete(node.path);
    else expandedDirs.add(node.path);
    renderExplorer();
  });
  const label = document.createElement('button');
  label.type = 'button';
  label.className = 'tree-name';
  label.textContent = node.name;
  label.title = node.path;
  label.addEventListener('click', () => selectFolder(node.path));
  const count = document.createElement('span');
  count.className = 'tree-count';
  count.textContent = node.count ? String(node.count) : '';
  row.append(twist, label, count);
  wrap.appendChild(row);
  if (hasKids && expandedDirs.has(node.path)) {
    const kids = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    for (const kid of kids) wrap.appendChild(renderTreeNode(kid, depth + 1));
  }
  return wrap;
}

function renderExplorer() {
  const host = $('folderTree');
  if (!host) return;
  if (folderPrefix && !longestRoot(folderPrefix)) folderPrefix = '';
  const forest = buildForest();
  for (const node of forest) {
    if (!seenRoots.has(node.path)) {
      seenRoots.add(node.path);
      expandedDirs.add(node.path);
    }
  }
  const scroll = $('explorerScroll');
  const top = scroll ? scroll.scrollTop : 0;
  host.replaceChildren();
  const all = document.createElement('button');
  all.type = 'button';
  all.className = 'tree-all' + (folderPrefix ? '' : ' on');
  all.textContent = 'All';
  all.addEventListener('click', () => selectFolder(''));
  host.appendChild(all);
  for (const node of forest) host.appendChild(renderTreeNode(node, 0));
  if (scroll) scroll.scrollTop = top;
}

function renderExcluded() {
  const wrap = $('excludedWrap');
  const ul = $('excludedList');
  if (!wrap || !ul) return;
  const paths = [...excludedPaths].filter(Boolean).sort((a, b) => a.localeCompare(b));
  wrap.hidden = paths.length === 0;
  ul.replaceChildren();
  for (const p of paths) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = p.split(/[/\\]/).pop();
    name.title = p;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Restore';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      restoreExcluded([p]);
    });
    li.append(name, btn);
    ul.appendChild(li);
  }
}

async function excludeSamples(paths) {
  try {
    const next = await api.excludeSamples(paths);
    excludedPaths = new Set(next);
    for (const p of paths) selectedPaths.delete(p);
    if (selectAnchor && !selectedPaths.has(selectAnchor)) selectAnchor = null;
    renderExcluded();
  } catch (e) {
    showNotice({ msg: `Couldn't exclude: ${e.message}` });
  }
}

async function restoreExcluded(paths) {
  try {
    const next = await api.restoreSamples(paths);
    excludedPaths = new Set(next);
    renderExcluded();
  } catch (e) {
    showNotice({ msg: `Couldn't restore: ${e.message}` });
  }
}

async function transcribeSamples(paths) {
  try {
    const result = await api.transcribe(paths);
    const n = result && result.transcribed ? result.transcribed : 0;
    const failed = result && result.failed ? result.failed : 0;
    showNotice({
      msg: failed
        ? `Transcribed ${n}. ${failed} failed${result.error ? `: ${result.error}` : ''}.`
        : `Transcribed ${n} sample${n === 1 ? '' : 's'}. Search matches the lyric text.`,
    });
  } catch (e) {
    showNotice({ msg: `Couldn't transcribe: ${e.message}` });
  }
}

// ------------------------------------------------------------ axes mode layout

function robustRange(values) {
  const vals = values.filter((v) => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  if (!vals.length) return [0, 1];
  const lo = vals[Math.floor(vals.length * 0.02)];
  const hi = vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.98))];
  return hi > lo ? [lo, hi] : [lo - 0.5, lo + 0.5];
}

function axisValues(key) {
  const raw = dataset.features[key];
  if (key === 'duration') return raw.map((v) => (v == null ? null : Math.log1p(v)));
  return raw;
}

function hash01(i, seed) {
  const x = Math.sin(i * 127.1 + seed) * 43758.5453;
  return x - Math.floor(x);
}

// Linear in the robust range; tails ease out instead of stacking on a wall.
function softAxis(u) {
  const a = Math.abs(u);
  if (a <= 0.86) return u;
  const t = (a - 0.86) / 0.55;
  return Math.sign(u) * (0.86 + 0.28 * (1 - Math.exp(-2.4 * t)));
}

function axesPositions() {
  const xs = axisValues(params.axes.x);
  const ys = axisValues(params.axes.y);
  const [x0, x1] = robustRange(xs);
  const [y0, y1] = robustRange(ys);
  const n = dataset.n;
  const pos = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const xv = xs[i], yv = ys[i];
    let x = xv == null ? -1.08 : ((xv - x0) / (x1 - x0) - 0.5) * 1.72;
    let y = yv == null ? -1.08 : ((yv - y0) / (y1 - y0) - 0.5) * 1.72;
    x = softAxis(x);
    y = softAxis(y);

    const edgeX = Math.max(0, Math.abs(x) - 0.5) / 0.6;
    const edgeY = Math.max(0, Math.abs(y) - 0.5) / 0.6;
    const jAmt = (e) => 0.014 + 0.22 * e * e;
    x += (hash01(i, 311.7) - 0.5) * jAmt(edgeX);
    y += (hash01(i, 7919.3) - 0.5) * jAmt(edgeY);
    // scatter along the wall so a row of maxed-out samples isn't a straight line
    x += (hash01(i, 1543.2) - 0.5) * 0.16 * edgeY * edgeY;
    y += (hash01(i, 9182.6) - 0.5) * 0.16 * edgeX * edgeX;

    const ax = Math.abs(x), ay = Math.abs(y);
    const m = Math.max(ax, ay, 1e-6);
    const rim = Math.max(0, (m - 0.42) / 0.75);
    const corner = (ax * ay) / (m * m);
    const s = 1 - 0.2 * rim * rim * corner;
    pos[i * 2] = x * s;
    pos[i * 2 + 1] = y * s;
  }
  return pos;
}

function axesRefresh() {
  if (params.mode === 'axes' && dataset && dataset.n) starmap.setPositions(axesPositions(), true);
}

// ------------------------------------------------------------ styling

function hslToRgb(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h * 12) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

// Hashing folder names to hues collides badly at small folder counts, so hues are
// dealt out by golden angle over the sorted folder list — maximally far apart.
let folderColors = new Map();
let instrumentColors = new Map();
let genreColors = new Map();
function hueMap(names) {
  const map = new Map();
  const uniq = [...new Set(names.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  uniq.forEach((name, i) => {
    const hue = (i * 0.618033988749895) % 1;
    map.set(name, hslToRgb(hue, 0.62, i % 2 ? 0.7 : 0.58));
  });
  return map;
}
function rebuildFolderColors() {
  folderColors = dataset ? hueMap(dataset.folders) : new Map();
}
function rebuildTagColors() {
  instrumentColors = dataset && dataset.categories ? hueMap(dataset.categories) : new Map();
  genreColors = dataset && dataset.genres ? hueMap(dataset.genres) : new Map();
}

// brand gradient: low = deep orange, high = pale yellow
function stellarColor(t) {
  const lo = [1.0, 0.35, 0.12], mid = [1.0, 0.76, 0.18], hi = [1.0, 0.95, 0.72];
  const mix = (a, b, u) => a.map((v, i) => v + (b[i] - v) * u);
  return t < 0.5 ? mix(lo, mid, t * 2) : mix(mid, hi, (t - 0.5) * 2);
}

function percentileRanks(values) {
  const idx = values.map((v, i) => [v == null || !Number.isFinite(v) ? -Infinity : v, i]).sort((a, b) => a[0] - b[0]);
  const ranks = new Float32Array(values.length);
  for (let r = 0; r < idx.length; r++) ranks[idx[r][1]] = idx.length > 1 ? r / (idx.length - 1) : 0.5;
  return ranks;
}

function restyle() {
  if (!dataset || !dataset.n) return;
  const n = dataset.n;
  const colors = new Float32Array(n * 3);
  const sizes = new Float32Array(n);
  const alphas = new Float32Array(n);

  const discrete = params.colorBy === 'folder' || params.colorBy === 'kind' || params.colorBy === 'instrument' || params.colorBy === 'genre';
  let colorRanks = null;
  if (!discrete) colorRanks = percentileRanks(dataset.features[params.colorBy]);
  let sizeRanks = null;
  if (params.sizeBy !== 'uniform') sizeRanks = percentileRanks(dataset.features[params.sizeBy]);

  for (let i = 0; i < n; i++) {
    let c;
    if (params.colorBy === 'folder') c = folderColors.get(dataset.folders[i]);
    else if (params.colorBy === 'kind') c = dataset.kinds && dataset.kinds[i] === 'loop' ? [1.0, 0.38, 0.12] : [1.0, 0.82, 0.22];
    else if (params.colorBy === 'instrument') c = instrumentColors.get(dataset.categories[i]) || [1.0, 0.76, 0.18];
    else if (params.colorBy === 'genre') c = genreColors.get(dataset.genres && dataset.genres[i]) || [1.0, 0.38, 0.12];
    else c = stellarColor(colorRanks[i]);
    colors[i * 3] = c[0];
    colors[i * 3 + 1] = c[1];
    colors[i * 3 + 2] = c[2];
    sizes[i] = sizeRanks ? 5.5 + 10 * Math.pow(sizeRanks[i], 1.4) : 8;
    let visible = sampleVisible(i);
    alphas[i] = visible ? 1.0 : 0.05;
  }
  starmap.setStyle(colors, sizes, alphas);
  updateStatus();
}

function sampleVisible(i) {
  if (!dataset) return true;
  if (folderPrefix) {
    const p = normPath(dataset.paths[i]);
    if (p !== folderPrefix && !p.startsWith(folderPrefix + '/')) return false;
  }
  if (activePlaylistId) {
    const pl = playlists.find((p) => p.id === activePlaylistId);
    if (pl) {
      const pathSet = playlistPathSets.get(pl.id);
      if (pathSet && !pathSet.has(dataset.paths[i])) return false;
    }
  }
  if (filterKind.size) {
    const k = dataset.kinds && dataset.kinds[i];
    if (!filterKind.has(k)) return false;
  }
  if (filterInstr.size) {
    const t = (dataset.categories && dataset.categories[i]) || '';
    if (!filterInstr.has(t)) return false;
  }
  if (filterGenre.size) {
    const g = (dataset.genres && dataset.genres[i]) || '';
    if (!filterGenre.has(g)) return false;
  }
  const maxOn = !params || params.maxDurationOn !== false;
  const maxSec = params && params.maxDuration != null ? params.maxDuration : 59;
  if (!ListControls.withinMaxDuration(dataset.features.duration[i], maxOn, maxSec)) return false;
  if (!filterText) return true;
  const kind = dataset.kinds && dataset.kinds[i];
  const bpm = dataset.bpms && dataset.bpms[i];
  const hay = [
    dataset.names[i],
    dataset.folders[i],
    dataset.categories && dataset.categories[i] || '',
    dataset.genres && dataset.genres[i] || '',
    kind === 'loop' ? 'loop' : kind === 'oneshot' ? 'one-shot oneshot' : '',
    bpm != null ? `${bpm} bpm` : '',
    dataset.lyrics && dataset.lyrics[i] || '',
  ].join(' ').toLowerCase();
  return hay.includes(filterText);
}

function tagCounts(get) {
  const m = new Map();
  if (!dataset) return m;
  for (let i = 0; i < dataset.n; i++) {
    const k = get(i);
    if (!k || k === '—' || k === '…') continue;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

function fillChipRow(el, counts, selected, order, labels) {
  el.replaceChildren();
  const keys = (order || [...counts.keys()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })))
    .filter((k) => counts.has(k));
  for (const key of [...selected]) if (!counts.has(key)) selected.delete(key);
  for (const key of keys) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tag-chip' + (selected.has(key) ? ' on' : '');
    btn.dataset.key = key;
    btn.append(labels && labels[key] ? labels[key] : key);
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = String(counts.get(key));
    btn.appendChild(n);
    el.appendChild(btn);
  }
  const heading = el.previousElementSibling;
  const empty = !keys.length;
  el.hidden = empty;
  if (heading && heading.tagName === 'H3') heading.hidden = empty;
}

function scrollTagCols(dy) {
  for (const id of ['filterInstr', 'filterGenre']) {
    const el = $(id);
    if (el) el.scrollTop += dy;
  }
}

function renderTagFilters() {
  const oneshot = $('kindOneshot');
  const loop = $('kindLoop');
  if (oneshot) oneshot.classList.toggle('on', filterKind.has('oneshot'));
  if (loop) loop.classList.toggle('on', filterKind.has('loop'));
  fillChipRow($('filterInstr'), tagCounts((i) => dataset.categories && dataset.categories[i]), filterInstr);
  fillChipRow($('filterGenre'), tagCounts((i) => dataset.genres && dataset.genres[i]), filterGenre);
  const active = filterKind.size + filterInstr.size + filterGenre.size;
  $('clearFilters').hidden = !active;
}

function bindTagFilters() {
  for (const id of ['kindOneshot', 'kindLoop']) {
    $(id).addEventListener('click', () => {
      const key = $(id).dataset.kind;
      if (filterKind.has(key)) filterKind.delete(key);
      else filterKind.add(key);
      renderTagFilters();
      restyle();
      refreshList(true);
      updateStatus();
    });
  }
  const rows = [
    ['filterInstr', filterInstr],
    ['filterGenre', filterGenre],
  ];
  for (const [id, set] of rows) {
    $(id).addEventListener('click', (e) => {
      const btn = e.target.closest('.tag-chip');
      if (!btn) return;
      const key = btn.dataset.key;
      if (set.has(key)) set.delete(key);
      else set.add(key);
      renderTagFilters();
      restyle();
      refreshList(true);
      updateStatus();
    });
  }
}

function toggleListTag(el) {
  const val = el.dataset.val;
  if (!val || val === '—' || val === '…') return;
  const set = el.dataset.kind === 'genre' ? filterGenre : filterInstr;
  if (set.has(val)) set.delete(val);
  else set.add(val);
  renderTagFilters();
  restyle();
  refreshList(true);
}

// ------------------------------------------------------------ list view

function refreshList(rebuildOrder) {
  if (!dataset) {
    listFiltered = [];
    renderListWindow();
    return;
  }
  if (rebuildOrder) {
    const idxs = [];
    for (let i = 0; i < dataset.n; i++) if (sampleVisible(i)) idxs.push(i);
    if (listShuffled) {
      // Fisher–Yates
      for (let i = idxs.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [idxs[i], idxs[j]] = [idxs[j], idxs[i]];
      }
    } else {
      const dir = listSort.dir;
    const key = listSort.key;
    idxs.sort((a, b) => {
      let cmp = 0;
      if (key === 'duration') {
        const da = dataset.features.duration[a], db = dataset.features.duration[b];
        cmp = (da ?? -1) - (db ?? -1);
      } else if (key === 'kind') {
        cmp = String(dataset.kinds[a] || '').localeCompare(String(dataset.kinds[b] || ''));
      } else if (key === 'bpm') {
        cmp = (dataset.bpms[a] ?? -1) - (dataset.bpms[b] ?? -1);
      } else if (key === 'tags' || key === 'category') {
        const ta = `${dataset.categories[a] || ''} ${dataset.genres && dataset.genres[a] || ''}`;
        const tb = `${dataset.categories[b] || ''} ${dataset.genres && dataset.genres[b] || ''}`;
        cmp = ta.localeCompare(tb, undefined, { sensitivity: 'base' });
      } else {
        cmp = dataset.names[a].localeCompare(dataset.names[b], undefined, { numeric: true, sensitivity: 'base' });
      }
      return cmp * dir || a - b;
    });
    }
    listFiltered = idxs;
    $('listSpacer').style.height = `${listFiltered.length * LIST_ROW_H}px`;
  }
  renderListWindow();
}

function renderListWindow() {
  const rowsEl = $('listRows');
  const scroll = $('listScroll');
  if (!rowsEl || !scroll || $('listWrap').hidden) return;
  const n = listFiltered.length;
  const viewH = scroll.clientHeight || 400;
  const start = Math.max(0, Math.floor(scroll.scrollTop / LIST_ROW_H) - 8);
  const end = Math.min(n, Math.ceil((scroll.scrollTop + viewH) / LIST_ROW_H) + 8);
  rowsEl.style.transform = `translateY(${start * LIST_ROW_H}px)`;

  const needed = end - start;
  while (rowsEl.childElementCount < needed) {
    rowsEl.appendChild(makeListRow());
  }
  while (rowsEl.childElementCount > needed) {
    rowsEl.removeChild(rowsEl.lastChild);
  }

  for (let r = 0; r < needed; r++) {
    const idx = listFiltered[start + r];
    paintListRow(rowsEl.children[r], idx);
  }
  syncHeaderCheck();
}

function syncHeaderCheck() {
  const box = $('listSelectAll');
  if (!box) return;
  const visible = dataset ? listFiltered.map((i) => dataset.paths[i]) : [];
  const state = ListControls.headerCheckState(selectedPaths, visible);
  box.checked = state === 'all' && visible.length > 0;
  box.indeterminate = state === 'some';
}

function onHeaderCheckClick(e) {
  e.preventDefault();
  e.stopPropagation();
  if (!dataset) return;
  const visible = listFiltered.map((i) => dataset.paths[i]);
  const state = ListControls.headerCheckState(selectedPaths, visible);
  if (state === 'all') {
    for (const p of visible) selectedPaths.delete(p);
  } else {
    for (const p of visible) selectedPaths.add(p);
    if (visible.length) selectAnchor = visible[visible.length - 1];
  }
  renderListWindow();
}

function affectedPaths(idx) {
  if (!dataset || !Number.isFinite(idx) || idx < 0) return [];
  return ListControls.batchPaths(selectedPaths, dataset.paths[idx]).filter((p) => libraryPaths.has(p));
}

function onCheckClick(box, shiftKey) {
  const row = box.closest('.list-row');
  if (!row || !dataset) return;
  const idx = parseInt(row.dataset.idx, 10);
  const path = dataset.paths[idx];
  if (!path) return;
  const ordered = listFiltered.map((i) => dataset.paths[i]);
  if (shiftKey && selectAnchor) {
    selectedPaths = ListControls.rangeSelect(selectedPaths, ordered, selectAnchor, path);
  } else if (selectedPaths.has(path)) {
    selectedPaths.delete(path);
    selectAnchor = path;
  } else {
    selectedPaths.add(path);
    selectAnchor = path;
  }
  renderListWindow();
}

function makeListRow() {
  const row = document.createElement('div');
  row.className = 'list-row';
  row.draggable = true;
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.className = 'list-check';
  check.tabIndex = -1;
  check.title = 'Select sample';
  const canvas = document.createElement('canvas');
  canvas.width = LIST_WAVE_W * 2;
  canvas.height = LIST_WAVE_H * 2;
  canvas.draggable = false;
  const dur = document.createElement('div');
  dur.className = 'list-dur';
  const name = document.createElement('div');
  name.className = 'list-name';
  const kind = document.createElement('div');
  kind.className = 'list-kind';
  const bpm = document.createElement('div');
  bpm.className = 'list-bpm';
  const tags = document.createElement('div');
  tags.className = 'list-tags';
  const actions = document.createElement('div');
  actions.className = 'list-actions';
  const sectionBtn = document.createElement('button');
  sectionBtn.className = 'list-section-btn';
  sectionBtn.type = 'button';
  sectionBtn.tabIndex = -1;
  sectionBtn.textContent = '✂';
  sectionBtn.title = 'Edit section';
  const edit = document.createElement('button');
  edit.className = 'list-edit-btn';
  edit.type = 'button';
  edit.tabIndex = -1;
  edit.textContent = '✎';
  edit.title = 'Edit sample';
  const fav = document.createElement('button');
  fav.className = 'list-fav-btn';
  fav.type = 'button';
  fav.tabIndex = -1;
  fav.title = 'Add to favorites';
  fav.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
  actions.append(sectionBtn, edit, fav);
  row.append(check, canvas, dur, name, kind, bpm, tags, actions);
  row.addEventListener('change', (e) => {
    if (e.target.classList.contains('list-vol')) {
      flushVolumeSave();
      return;
    }
    const sel = e.target.closest('.list-edit-kind, .list-edit-instr, .list-edit-genre');
    if (sel) commitRowTags(row);
  });
  return row;
}

// The editor lives on one row at a time; rows are recycled by the virtual list,
// so the open editor is tracked by dataset index rather than by element.
function openRowEditor(idx) {
  if (editingIdx === idx) return;
  editingIdx = idx;
  renderListWindow();
  const row = $('listRows').querySelector('.list-row.editing');
  const first = row && row.querySelector('select');
  if (first) first.focus();
}

function closeRowEditor(repaint = true) {
  if (editingIdx < 0) return;
  editingIdx = -1;
  if (repaint) renderListWindow();
}

function makeTagSelect(cls, values, current) {
  const sel = document.createElement('select');
  sel.className = cls;
  const opts = values.includes(current) || current == null ? values : [current, ...values];
  for (const v of opts) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v;
    if (v === current) o.selected = true;
    sel.appendChild(o);
  }
  return sel;
}

async function commitRowTags(row) {
  const idx = parseInt(row.dataset.idx, 10);
  if (!Number.isFinite(idx) || !dataset) return;
  const kind = row.querySelector('.list-edit-kind').value;
  const instrument = row.querySelector('.list-edit-instr').value;
  const genre = row.querySelector('.list-edit-genre').value;
  const paths = affectedPaths(idx);
  for (const p of paths) {
    const i = dataset.paths.indexOf(p);
    if (i < 0) continue;
    dataset.kinds[i] = kind;
    dataset.categories[i] = instrument === '—' ? '—' : instrument;
    dataset.genres[i] = genre === '—' ? '—' : genre;
    if (kind !== 'loop') dataset.bpms[i] = null;
  }
  try {
    await api.setSampleTags(paths, { kind, instrument, genre });
  } catch (e) {
    showNotice({ msg: `Couldn't save tags: ${e.message}` });
  }
  renderTagFilters();
  restyle();
  renderListWindow();
}

async function cycleKindAt(idx) {
  if (!dataset || !Number.isFinite(idx)) return;
  const kind = dataset.kinds ? dataset.kinds[idx] : null;
  if (!ListControls.isCyclableKind(kind)) return;
  const next = ListControls.cycleKind(kind);
  const paths = affectedPaths(idx);
  for (const p of paths) {
    const i = dataset.paths.indexOf(p);
    if (i < 0) continue;
    dataset.kinds[i] = next;
    if (next !== 'loop') dataset.bpms[i] = null;
  }
  renderTagFilters();
  restyle();
  renderListWindow();
  try {
    await api.setSampleTags(paths, { kind: next });
  } catch (e) {
    showNotice({ msg: `Couldn't save tags: ${e.message}` });
  }
}

function sampleVolume(idx) {
  const arr = dataset && dataset.volumes;
  const v = arr ? arr[idx] : 1;
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
}

function paintVolumeEditor(label, pct) {
  const val = label.querySelector('.list-edit-vol-val');
  if (val) val.textContent = `${pct}%`;
  const vol = label.querySelector('.list-vol');
  if (!vol) return;
  const title = `Sample volume ${pct}%`;
  vol.title = title;
  label.title = title;
  if (document.activeElement !== vol) vol.value = String(pct);
}

function makeVolumeEditor(pct) {
  const label = document.createElement('label');
  label.className = 'list-edit-vol';
  const name = document.createElement('span');
  name.className = 'list-edit-vol-name';
  name.textContent = 'Vol';
  const val = document.createElement('span');
  val.className = 'list-edit-vol-val';
  const vol = document.createElement('input');
  vol.type = 'range';
  vol.className = 'list-vol';
  vol.min = '0';
  vol.max = '100';
  vol.step = '1';
  vol.tabIndex = -1;
  label.append(name, val, vol);
  paintVolumeEditor(label, pct);
  return label;
}

function paintListRow(row, idx) {
  row.dataset.idx = String(idx);
  const path = dataset.paths[idx];
  row.classList.toggle('playing', idx === playingIdx);
  row.classList.toggle('selected', selectedPaths.has(path));
  row.classList.toggle('sectioning', path === sectionEditPath);
  const secBtn = row.querySelector('.list-section-btn');
  const secState = sectionByPath.get(path);
  secBtn.title = secState && secState.rate !== 1
    ? `Edit section · ${SectionEditor.formatRate(secState.rate)}`
    : 'Edit section';
  const check = row.querySelector('.list-check');
  check.checked = selectedPaths.has(path);
  drawWaveform(row.querySelector('canvas'), idx);
  const favBtn = row.querySelector('.list-fav-btn');
  const favSet = playlistPathSets.get('pl_favorites');
  const isFav = favSet && favSet.has(dataset.paths[idx]);
  favBtn.classList.toggle('active', !!isFav);
  const favCount = selectedPaths.has(path) ? selectedPaths.size : 1;
  favBtn.title = isFav
    ? (favCount > 1 ? `Remove ${favCount} samples from favorites` : 'Remove from favorites')
    : (favCount > 1 ? `Add ${favCount} samples to favorites` : 'Add to favorites');
  const dur = dataset.features.duration[idx];
  row.querySelector('.list-dur').textContent = dur != null ? formatDur(dur) : '—';
  const name = row.querySelector('.list-name');
  name.textContent = dataset.names[idx];
  const lyricLine = dataset.lyrics && dataset.lyrics[idx];
  name.title = lyricLine ? `${dataset.paths[idx]}\n${lyricLine}` : dataset.paths[idx];
  const kind = dataset.kinds ? dataset.kinds[idx] : null;
  const kindEl = row.querySelector('.list-kind');
  const bpm = dataset.bpms ? dataset.bpms[idx] : null;
  const bpmEl = row.querySelector('.list-bpm');
  const tags = row.querySelector('.list-tags');
  const instr = dataset.categories ? dataset.categories[idx] : '';
  const genre = dataset.genres ? dataset.genres[idx] : '';

  const editing = idx === editingIdx;
  row.classList.toggle('editing', editing);
  const cyclable = ListControls.isCyclableKind(kind);
  if (editing) {
    kindEl.classList.remove('loop', 'cyclable');
    kindEl.title = '';
    kindEl.replaceChildren(makeTagSelect('list-edit-kind', ['oneshot', 'loop'], kind === 'loop' ? 'loop' : 'oneshot'));
    // relabel the kind select options for readability
    const ks = kindEl.querySelector('select');
    for (const o of ks.options) o.textContent = o.value === 'loop' ? 'Loop' : 'One-shot';
    bpmEl.textContent = kind === 'loop' && bpm != null ? String(bpm) : '—';
    tags.classList.add('edit');
    const pct = Math.round(sampleVolume(idx) * 100);
    let volLabel = tags.querySelector('.list-edit-vol');
    const hadVol = !!volLabel;
    if (!volLabel) volLabel = makeVolumeEditor(pct);
    else paintVolumeEditor(volLabel, pct);
    const instrSel = makeTagSelect('list-edit-instr', ['—', ...tagVocab.instruments], instr && instr !== '…' ? instr : '—');
    const genreSel = makeTagSelect('list-edit-genre', ['—', ...tagVocab.genres], genre && genre !== '…' ? genre : '—');
    if (!hadVol) {
      tags.replaceChildren(instrSel, genreSel, volLabel);
    } else {
      const existingInstr = tags.querySelector('.list-edit-instr');
      const existingGenre = tags.querySelector('.list-edit-genre');
      if (existingInstr) existingInstr.replaceWith(instrSel);
      else tags.insertBefore(instrSel, volLabel);
      if (existingGenre) existingGenre.replaceWith(genreSel);
      else volLabel.before(genreSel);
    }
    return;
  }

  kindEl.textContent = kind === 'loop' ? 'Loop' : kind === 'oneshot' ? 'One-shot' : '—';
  kindEl.classList.toggle('loop', kind === 'loop');
  kindEl.classList.toggle('cyclable', cyclable);
  kindEl.title = cyclable ? 'Double-click to cycle loop / one-shot' : '';
  bpmEl.textContent = kind === 'loop' && bpm != null ? String(bpm) : '—';
  tags.classList.remove('edit');
  tags.replaceChildren();
  let any = false;
  if (instr && instr !== '—') {
    tags.appendChild(listTagChip(instr, 'instr', instr === 'Uncategorized' || instr === '…'));
    any = true;
  }
  if (genre && genre !== '—') {
    tags.appendChild(listTagChip(genre, 'genre', genre === 'Uncategorized' || genre === '…'));
    any = true;
  }
  if (!any) {
    const s = document.createElement('span');
    s.textContent = '—';
    s.className = 'dim';
    tags.appendChild(s);
  }
}

function listTagChip(val, kind, dim) {
  const s = document.createElement('span');
  s.textContent = val;
  s.dataset.val = val;
  s.dataset.kind = kind;
  if (kind === 'genre') s.classList.add('genre');
  if (dim) s.classList.add('dim');
  return s;
}

function formatDur(sec) {
  if (sec < 10) return `${sec.toFixed(2)} s`;
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function drawWaveform(canvas, idx) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = 'rgba(26, 20, 14, 0.9)';
  ctx.fillRect(0, 0, w, h);
  const mid = h / 2;
  const peaks = dataset.peaks;
  ctx.fillStyle = '#ffc107';
  if (!peaks) {
    ctx.fillRect(0, mid - 1, w, 2);
    return;
  }
  const off = idx * PEAK_BINS;
  const barW = w / PEAK_BINS;
  for (let i = 0; i < PEAK_BINS; i++) {
    const amp = (peaks[off + i] || 0) / 255;
    const bh = Math.max(1, amp * (h * 0.86));
    ctx.globalAlpha = 0.45 + amp * 0.55;
    ctx.fillRect(i * barW, mid - bh / 2, Math.max(1, barW - 0.5), bh);
  }
  ctx.globalAlpha = 1;
  const sec = sectionForIdx(idx);
  if (sec && sec.end - sec.start < 0.999) {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
    ctx.fillRect(0, 0, sec.start * w, h);
    ctx.fillRect(sec.end * w, 0, Math.max(0, 1 - sec.end) * w, h);
    ctx.fillStyle = '#fff6ea';
    ctx.fillRect(Math.round(sec.start * w), 0, 1, h);
    ctx.fillRect(Math.max(0, Math.round(sec.end * w) - 1), 0, 1, h);
  }
  if (idx !== playingIdx || (!playBuf && scrubFrac == null && !playPending)) return;
  let frac = 0;
  if (scrubFrac != null) frac = scrubFrac;
  else if (playBuf && playBuf.duration > 0) frac = currentPlaySec() / playBuf.duration;
  frac = Math.min(1, Math.max(0, frac));
  const x = frac * w;
  const trackH = 6;
  ctx.fillStyle = 'rgba(243, 230, 212, 0.2)';
  ctx.fillRect(0, h - trackH, w, trackH);
  ctx.fillStyle = '#ffc107';
  ctx.fillRect(0, h - trackH, x, trackH);
  ctx.fillStyle = '#fff6ea';
  ctx.fillRect(Math.max(0, Math.round(x) - 1), 0, 2, h);
}

function bindListPointer() {
  const rowsEl = $('listRows');
  let downPos = null;
  let downIdx = -1;
  let dragStarted = false;

  rowsEl.addEventListener('click', (e) => {
    const box = e.target.closest('.list-check');
    if (box) {
      e.preventDefault();
      e.stopPropagation();
      onCheckClick(box, e.shiftKey);
      return;
    }
    const secBtn = e.target.closest('.list-section-btn');
    if (secBtn) {
      e.preventDefault();
      e.stopPropagation();
      const row = secBtn.closest('.list-row');
      if (!row) return;
      openSectionEditor(parseInt(row.dataset.idx, 10));
      return;
    }
    const fav = e.target.closest('.list-fav-btn');
    if (fav) {
      e.stopPropagation();
      const row = fav.closest('.list-row');
      if (!row) return;
      toggleFavorite(parseInt(row.dataset.idx, 10));
      return;
    }
    const btn = e.target.closest('.list-edit-btn');
    if (!btn) return;
    e.stopPropagation();
    const row = btn.closest('.list-row');
    if (!row) return;
    const idx = parseInt(row.dataset.idx, 10);
    if (idx === editingIdx) closeRowEditor();
    else openRowEditor(idx);
  });

  rowsEl.addEventListener('dblclick', (e) => {
    const kindEl = e.target.closest('.list-kind');
    if (!kindEl || e.target.closest('select')) return;
    e.preventDefault();
    e.stopPropagation();
    const row = kindEl.closest('.list-row');
    if (!row) return;
    cycleKindAt(parseInt(row.dataset.idx, 10));
  });

  rowsEl.addEventListener('input', (e) => {
    if (!e.target.classList.contains('list-vol')) return;
    const row = e.target.closest('.list-row');
    if (!row) return;
    applyVolume(parseInt(row.dataset.idx, 10), parseInt(e.target.value, 10) / 100);
  });

  rowsEl.addEventListener('pointerdown', (e) => {
    const canvas = e.target.closest('canvas');
    if (!canvas || e.button !== 0) return;
    const row = canvas.closest('.list-row');
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();
    beginScrub(parseInt(row.dataset.idx, 10), canvas, e);
  });

  // dragstart's target is the draggable row itself, never the control that was pressed,
  // so a press on a slider or button turns the row's dragging off until the press ends.
  // Without this, dragging the volume slider drags the whole row out as a file.
  const ROW_CONTROLS = '.list-check, .list-vol, .list-edit-vol, input, select, .list-edit-btn, .list-section-btn, .list-fav-btn, canvas, button';
  rowsEl.addEventListener('pointerdown', (e) => {
    if (!e.target.closest(ROW_CONTROLS)) return;
    const row = e.target.closest('.list-row');
    if (!row || !row.draggable) return;
    row.draggable = false;
    const restore = () => {
      row.draggable = true;
      window.removeEventListener('pointerup', restore, true);
      window.removeEventListener('pointercancel', restore, true);
    };
    window.addEventListener('pointerup', restore, true);
    window.addEventListener('pointercancel', restore, true);
  }, true);

  // Native file drag. preventDefault drops the HTML payload, then startDrag
  // attaches the sample as a real file. Audacity imports that and ignores a
  // drag that was started later from mousemove.
  rowsEl.addEventListener('dragstart', (e) => {
    const row = e.target.closest('.list-row');
    if (!row || !dataset) {
      e.preventDefault();
      return;
    }
    if (e.target.closest(ROW_CONTROLS)) {
      e.preventDefault();
      return;
    }
    const idx = parseInt(row.dataset.idx, 10);
    const file = dataset.paths[idx];
    if (!file) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    dragStarted = true;
    osDragPath = file;
    api.startDrag(file);
  });

  rowsEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const editRow = e.target.closest('.list-row');
    if (editingIdx >= 0 && !e.target.closest('select')) {
      if (!editRow || parseInt(editRow.dataset.idx, 10) !== editingIdx) closeRowEditor();
    }
    if (e.target.closest('.list-check, .list-vol, .list-edit-vol, .list-kind, select, .list-edit-btn, .list-section-btn, .list-fav-btn, canvas')) return;
    const chip = e.target.closest('.list-tags span');
    if (chip && chip.dataset.val) {
      toggleListTag(chip);
      downIdx = -1;
      downPos = null;
      return;
    }
    const row = e.target.closest('.list-row');
    if (!row) return;
    downIdx = parseInt(row.dataset.idx, 10);
    downPos = { x: e.clientX, y: e.clientY };
    dragStarted = false;
  });

  window.addEventListener('mouseup', () => {
    if (downIdx >= 0 && !dragStarted) handleClick(downIdx);
    downPos = null;
    downIdx = -1;
    dragStarted = false;
  });

  // A sample dragged out of the app can be dropped back onto a playlist entry
  // (HTML5 drag events fire for OS drags re-entering the window). The dropped
  // file's path comes from dataTransfer; osDragPath is the fallback.
  document.addEventListener('mousedown', () => { osDragPath = null; });

  rowsEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const row = e.target.closest('.list-row');
    if (!row || !dataset) return;
    const idx = parseInt(row.dataset.idx, 10);
    showContextMenu(idx, e.clientX, e.clientY);
  });

  $('listScroll').addEventListener('mousedown', (e) => {
    if (!e.target.closest('.list-row')) closeRowEditor();
  });
}

// ------------------------------------------------------------ interaction

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
function noteName(midi) {
  const m = Math.round(midi);
  return `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}

function handleHover(idx, mx, my) {
  const tip = $('tooltip');
  if (idx < 0 || !dataset) { tip.hidden = true; return; }
  const f = dataset.features;
  const parts = [`${f.duration[idx] != null ? f.duration[idx].toFixed(2) : '?'} s`];
  const kind = dataset.kinds && dataset.kinds[idx];
  if (kind === 'loop') {
    const bpm = dataset.bpms && dataset.bpms[idx];
    parts.push(bpm != null ? `Loop ${bpm} BPM` : 'Loop');
  } else if (kind === 'oneshot') {
    parts.push('One-shot');
  }
  if (dataset.categories && dataset.categories[idx] && dataset.categories[idx] !== '—') parts.push(dataset.categories[idx]);
  if (dataset.genres && dataset.genres[idx] && dataset.genres[idx] !== '—') parts.push(dataset.genres[idx]);
  if (f.pitch[idx] != null) parts.push(noteName(f.pitch[idx]));
  if (f.brightness[idx] != null) parts.push(`${Math.round(Math.pow(2, f.brightness[idx]))} Hz`);
  if (f.loudness[idx] != null) parts.push(`${f.loudness[idx].toFixed(1)} dB`);
  tip.innerHTML = `<div class="t-name"></div><div class="t-meta"></div><div class="t-lyrics" hidden></div>`;
  tip.querySelector('.t-name').textContent = dataset.names[idx];
  tip.querySelector('.t-meta').textContent = `${dataset.folders[idx]}  ·  ${parts.join('  ·  ')}`;
  const lyrics = dataset.lyrics && dataset.lyrics[idx];
  const lyricEl = tip.querySelector('.t-lyrics');
  if (lyrics) {
    lyricEl.hidden = false;
    lyricEl.textContent = lyrics;
  }
  tip.hidden = false;
  const wrap = $('stage') || $('mapWrap');
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  let x = mx + 16, y = my + 14;
  if (x + tw > wrap.clientWidth - 8) x = mx - tw - 12;
  if (y + th > wrap.clientHeight - 8) y = my - th - 12;
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
  $('statusLeft').textContent = dataset.paths[idx];
}

// ------------------------------------------------------------ audio

let audioCtx = null;
let currentSource = null;
let masterGain = null;
let sampleGain = null;
let playBuf = null;
let playOffset = 0;
let playStartedAt = 0;
let queuedFrac = 0;
let scrubFrac = null;
let scrubbing = false;
let scrubMove = null;
let scrubUp = null;
let playheadRaf = 0;
let playGen = 0;
let playPending = false;
let paused = false;
let volumeSaveTimer = null;
let volumeSaveGen = 0;

function clearPlayingHighlight() {
  playingIdx = -1;
  if (starmap) starmap.setPlaying(-1);
  if (params && params.view === 'list') renderListWindow();
  syncNowPlaying();
}

function ensureAudio() {
  if (!audioCtx) audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  if (!masterGain) {
    masterGain = audioCtx.createGain();
    masterGain.gain.value = params.volume == null ? 0.9 : params.volume;
    masterGain.connect(audioCtx.destination);
  }
  return audioCtx;
}

function stopSource() {
  if (currentSource) {
    currentSource.onended = null;
    try { currentSource.stop(); } catch { /* already stopped */ }
    try { currentSource.disconnect(); } catch { /* already disconnected */ }
    currentSource = null;
  }
  if (sampleGain) {
    try { sampleGain.disconnect(); } catch { /* already disconnected */ }
    sampleGain = null;
  }
}

function endScrubListeners() {
  if (scrubMove) window.removeEventListener('pointermove', scrubMove);
  if (scrubUp) window.removeEventListener('pointerup', scrubUp);
  scrubMove = null;
  scrubUp = null;
}

function stopPlayhead() {
  if (playheadRaf) cancelAnimationFrame(playheadRaf);
  playheadRaf = 0;
}

function stopAudio() {
  StemPanel.stop();
  playGen++;
  playPending = false;
  paused = false;
  playlistPlayQueue = null;
  playlistPlayPos = -1;
  scrubbing = false;
  scrubFrac = null;
  queuedFrac = 0;
  auditionMode = null;
  playBuf = null;
  endScrubListeners();
  stopSource();
  stopPlayhead();
  clearPlayingHighlight();
  syncTransportButtons();
}

function pauseAudio() {
  if (!dataset || !sectionEditPath) return;
  const idx = dataset.paths.indexOf(sectionEditPath);
  if (idx < 0 || playingIdx !== idx) return;
  pauseTransport();
}

function pauseTransport() {
  if (playingIdx < 0) return;
  if (paused) {
    if (!playBuf) return;
    beginSource(playBuf, playOffset, playGen, { resume: true });
    syncNowPlaying();
    return;
  }
  if (!currentSource) return;
  playOffset = currentPlaySec();
  playGen++;
  stopSource();
  stopPlayhead();
  playPending = false;
  paused = true;
  paintPlayingWave();
  syncTransportButtons();
  syncNowPlaying();
}

function syncTransportButtons() {
  const btn = $('sePause');
  if (!btn) return;
  const onThis = !!(sectionEditPath && dataset && playingIdx >= 0 && dataset.paths[playingIdx] === sectionEditPath);
  btn.textContent = paused && onThis ? 'Resume' : 'Pause';
}

function currentPlaySec() {
  if (!playBuf) return 0;
  if (!currentSource || !audioCtx) return playOffset;
  const rate = currentSource.playbackRate ? (currentSource.playbackRate.value || 1) : 1;
  let t = playOffset + (audioCtx.currentTime - playStartedAt) * rate;
  if (currentSource.loop && playBuf.duration > 0) {
    const start = currentSource.loopStart || 0;
    const end = currentSource.loopEnd > start ? currentSource.loopEnd : playBuf.duration;
    const span = end - start;
    if (span > 0 && t >= end) t = start + ((t - start) % span);
  }
  return Math.min(playBuf.duration, Math.max(0, t));
}

function paintPlayingWave() {
  if (sectionEditPath && params && params.view === 'editor') drawSectionWave();
  syncNowPlaying();
  if (!params || params.view !== 'list' || !$('listRows')) return;
  for (const row of $('listRows').children) {
    if (parseInt(row.dataset.idx, 10) === playingIdx) {
      drawWaveform(row.querySelector('canvas'), playingIdx);
      return;
    }
  }
}

function kickPlayhead() {
  if (playheadRaf) return;
  const loop = () => {
    if (playingIdx < 0 || (!currentSource && !playPending && scrubFrac == null)) {
      playheadRaf = 0;
      return;
    }
    paintPlayingWave();
    playheadRaf = requestAnimationFrame(loop);
  };
  playheadRaf = requestAnimationFrame(loop);
}

function beginSource(buf, offsetSec, gen, opts) {
  StemPanel.stop();
  const resume = !!(opts && opts.resume);
  ensureAudio();
  stopSource();
  const src = audioCtx.createBufferSource();
  src.buffer = buf;
  sampleGain = audioCtx.createGain();
  sampleGain.gain.value = playingIdx >= 0 ? sampleVolume(playingIdx) : 1;
  src.connect(sampleGain).connect(masterGain);
  src.onended = () => onSourceEnded(gen);
  const dur = buf.duration || 0;
  const bounds = sectionBounds(playingIdx, dur);
  // One playbackRate on the source. A looped section uses the same rate as the rest of this sample.
  const rate = bounds ? SectionEditor.clampRate(bounds.rate) : 1;
  src.playbackRate.value = rate;
  let t = Math.max(0, Math.min(offsetSec, Math.max(0, dur - 0.01)));
  const inEditor = !!(params && params.view === 'editor' && sectionEditPath
    && dataset && playingIdx >= 0 && dataset.paths[playingIdx] === sectionEditPath);
  const trimmed = !!(bounds && SectionEditor.isTrimFraction(bounds.start, bounds.end) && bounds.endSec > bounds.startSec);
  if (bounds && bounds.loop && bounds.endSec > bounds.startSec) {
    src.loop = true;
    src.loopStart = bounds.startSec;
    src.loopEnd = bounds.endSec;
    t = SectionEditor.loopStartOffset(bounds.startSec, bounds.endSec, t);
    src.start(0, t);
  } else if (trimmed && (auditionMode === 'section' || !inEditor)) {
    let start;
    if (resume) start = Math.min(bounds.endSec - 0.01, Math.max(bounds.startSec, t));
    else if (t < bounds.startSec || t >= bounds.endSec || auditionMode === 'section') {
      start = SectionEditor.loopStartOffset(bounds.startSec, bounds.endSec, bounds.startSec);
    } else start = t;
    t = start;
    src.start(0, t, Math.max(0.01, bounds.endSec - start));
  } else {
    src.start(0, t);
  }
  currentSource = src;
  playOffset = t;
  playStartedAt = audioCtx.currentTime;
  playPending = false;
  paused = false;
  kickPlayhead();
  syncTransportButtons();
}

function onSourceEnded(gen) {
  if (gen !== playGen) return;
  currentSource = null;
  if (sampleGain) {
    try { sampleGain.disconnect(); } catch { /* already disconnected */ }
    sampleGain = null;
  }
  playPending = false;
  if (playlistPlayQueue && playlistPlayPos >= 0) {
    const nextPos = playlistPlayPos + 1;
    if (nextPos < playlistPlayQueue.length) {
      playlistPlayPos = nextPos;
      const nextIdx = playlistPlayQueue[nextPos];
      playingIdx = -1;
      handleClick(nextIdx);
      return;
    }
  }
  playBuf = null;
  clearPlayingHighlight();
  syncTransportButtons();
}

function seekFractionFor(idx, fraction) {
  const sec = sectionForIdx(idx);
  if (sec && sec.loop && sec.end > sec.start) return Math.min(sec.end, Math.max(sec.start, fraction));
  return fraction;
}

function seekPlayback(fraction) {
  if (!playBuf || playingIdx < 0) return;
  const gen = playGen;
  const frac = seekFractionFor(playingIdx, fraction);
  beginSource(playBuf, ListControls.scrubSeconds(frac, playBuf.duration), gen);
}

async function loadAudioBuffer(idx) {
  const bytes = await api.readAudio(dataset.paths[idx]);
  ensureAudio();
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  try {
    return await audioCtx.decodeAudioData(ab);
  } catch {
    // Chromium rejects ADPCM, A-law/mu-law and MP3-in-WAV; the main process
    // decodes those itself (mono) so they can still be auditioned
    const pcm = await api.decodeAudio(dataset.paths[idx]);
    const data = pcm.data instanceof Float32Array ? pcm.data : new Float32Array(pcm.data.buffer || pcm.data);
    const buf = audioCtx.createBuffer(1, data.length, pcm.sr);
    buf.copyToChannel(data, 0);
    return buf;
  }
}

async function startPlayback(idx, frac, mode) {
  if (!dataset || idx < 0 || idx >= dataset.n) return;
  setFocus(idx);
  paused = false;
  auditionMode = mode || null;
  queuedFrac = Math.min(1, Math.max(0, frac || 0));
  if (playingIdx === idx && playBuf && !playPending) {
    seekPlayback(queuedFrac);
    if (starmap) starmap.setPlaying(idx);
    paintPlayingWave();
    return;
  }
  playGen++;
  const gen = playGen;
  stopSource();
  playingIdx = idx;
  playPending = true;
  playBuf = null;
  if (starmap) starmap.setPlaying(idx);
  if (params.view === 'list') renderListWindow();
  kickPlayhead();
  try {
    const buf = await loadAudioBuffer(idx);
    if (gen !== playGen) return;
    playBuf = buf;
    beginSource(buf, ListControls.scrubSeconds(queuedFrac, buf.duration), gen);
    paintPlayingWave();
  } catch (e) {
    if (gen !== playGen) return;
    playPending = false;
    clearPlayingHighlight();
    showNotice({ kind: 'warn', msg: `Can't play ${dataset.names[idx]}: ${e.message}` });
  }
}

function focusIndex() {
  if (!dataset || !focusPath) return -1;
  return dataset.paths.indexOf(focusPath);
}

function setFocus(idx) {
  if (!dataset || idx < 0 || idx >= dataset.n) return;
  focusPath = dataset.paths[idx];
  syncNowPlaying();
}

// The now-playing waveform is the sample on screen: drag it out like a list row,
// and right-click it to open that sample in the editor.
function bindNowPlayingWave() {
  const canvas = $('npWave');
  if (!canvas) return;

  canvas.addEventListener('dragstart', (e) => {
    const idx = focusIndex();
    if (idx < 0 || !dataset) {
      e.preventDefault();
      return;
    }
    const file = dataset.paths[idx];
    if (!file) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    osDragPath = file;
    api.startDrag(file);
  });

  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const idx = focusIndex();
    if (idx < 0) return;
    openSectionEditor(idx);
  });
}

function syncNowPlaying() {
  const name = $('npName');
  const canvas = $('npWave');
  const play = $('npPlay');
  const pause = $('npPause');
  if (!name || !canvas || !play || !pause) return;
  const idx = focusIndex();
  if (idx < 0) {
    name.textContent = 'Nothing selected';
    name.title = '';
    play.disabled = true;
    pause.disabled = true;
    play.classList.remove('on');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }
  name.textContent = dataset.names[idx];
  name.title = dataset.paths[idx];
  play.disabled = false;
  const active = playingIdx === idx && (currentSource || paused);
  pause.disabled = !active;
  play.classList.toggle('on', active && !paused && !playPending);
  drawWaveform(canvas, idx);
}

function handleClick(idx) {
  if (!dataset || scrubbing) return;
  setFocus(idx);
  if (playingIdx === idx && (currentSource || playPending || paused)) {
    stopAudio();
    return;
  }
  startPlayback(idx, 0);
}

function canvasFraction(canvas, e) {
  const rect = canvas.getBoundingClientRect();
  return ListControls.scrubFraction(e.clientX - rect.left, rect.width);
}

function beginScrub(idx, canvas, e) {
  if (!dataset || !Number.isFinite(idx)) return;
  auditionMode = null;
  endScrubListeners();
  scrubbing = true;
  scrubFrac = canvasFraction(canvas, e);
  queuedFrac = scrubFrac;
  if (playingIdx === idx && playBuf && !playPending) seekPlayback(scrubFrac);
  else startPlayback(idx, scrubFrac);
  paintPlayingWave();
  let lastSeek = 0;
  scrubMove = (ev) => {
    if (!scrubbing) return;
    const row = [...$('listRows').children].find((r) => parseInt(r.dataset.idx, 10) === idx);
    const live = row ? row.querySelector('canvas') : canvas;
    scrubFrac = canvasFraction(live, ev);
    queuedFrac = scrubFrac;
    const now = performance.now();
    if (playingIdx === idx && playBuf && now - lastSeek > 50) {
      lastSeek = now;
      seekPlayback(scrubFrac);
    }
    paintPlayingWave();
  };
  scrubUp = () => {
    endScrubListeners();
    if (scrubbing && playingIdx === idx && playBuf && scrubFrac != null) seekPlayback(scrubFrac);
    scrubbing = false;
    scrubFrac = null;
    paintPlayingWave();
  };
  window.addEventListener('pointermove', scrubMove);
  window.addEventListener('pointerup', scrubUp);
}

function applyVolume(idx, value) {
  if (!dataset || !Number.isFinite(idx)) return;
  setSampleVolumes(affectedPaths(idx), value);
}

// Sets and saves the volume of exactly these samples (the editor changes only its own).
function setSampleVolumes(paths, value) {
  if (!dataset || !paths.length) return;
  const level = Math.min(1, Math.max(0, value));
  for (const p of paths) {
    const i = dataset.paths.indexOf(p);
    if (i < 0) continue;
    dataset.volumes[i] = level;
    pendingVolumes.set(p, level);
  }
  const pct = Math.round(level * 100);
  for (const row of $('listRows').children) {
    const i = parseInt(row.dataset.idx, 10);
    if (!Number.isFinite(i) || !paths.includes(dataset.paths[i])) continue;
    const label = row.querySelector('.list-edit-vol');
    if (label) paintVolumeEditor(label, pct);
  }
  if (sampleGain && audioCtx && playingIdx >= 0 && paths.includes(dataset.paths[playingIdx])) {
    sampleGain.gain.setValueAtTime(level, audioCtx.currentTime);
  }
  if (sectionEditPath && paths.includes(sectionEditPath)) syncEditorVolume();
  StemPanel.syncVolume();
  scheduleVolumeSave();
}

function scheduleVolumeSave() {
  clearTimeout(volumeSaveTimer);
  volumeSaveTimer = setTimeout(() => flushVolumeSave(), 200);
}

async function flushVolumeSave() {
  clearTimeout(volumeSaveTimer);
  if (!pendingVolumes.size) return;
  const gen = ++volumeSaveGen;
  const groups = new Map();
  for (const [p, v] of pendingVolumes) {
    const stored = ListControls.volumeOverride(v);
    const key = stored == null ? '1' : String(stored);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  try {
    for (const [key, paths] of groups) {
      await api.setSampleTags(paths, { volume: key === '1' ? 1 : Number(key) });
      if (gen !== volumeSaveGen) return;
    }
    if (gen !== volumeSaveGen) return;
    pendingVolumes.clear();
  } catch (e) {
    showNotice({ msg: `Couldn't save volume: ${e.message}` });
  }
}

// ------------------------------------------------------------ status / progress

function updateStatus() {
  if (!dataset || !dataset.n) {
    $('statusLeft').textContent = 'No samples yet';
    return;
  }
  const withEmb = dataset.hasEmb.filter(Boolean).length;
  let txt = `${dataset.n.toLocaleString()} samples`;
  if (withEmb) txt += `  ·  ${withEmb.toLocaleString()} with AI embedding`;
  const lengthOn = params && params.maxDurationOn !== false;
  if (filterText || lengthOn || filterKind.size || filterInstr.size || filterGenre.size || folderPrefix) {
    let vis = 0;
    for (let i = 0; i < dataset.n; i++) if (sampleVisible(i)) vis++;
    txt += `  ·  ${vis.toLocaleString()} shown`;
  }
  $('statusLeft').textContent = txt;
}

function showProgress({ phase, done, total, msg }) {
  const wrap = $('progressWrap');
  const img = $('progressLogo');
  if (phase === 'idle') {
    wrap.hidden = true;
    if (img) img.dataset.playing = '';
    updateStatus();
    return;
  }
  if (wrap.hidden && img) {
    img.src = img.getAttribute('src');
    img.dataset.playing = '1';
  }
  wrap.hidden = false;
  $('progressBar').style.width = total ? `${Math.round((done / total) * 100)}%` : '15%';
  $('progressText').textContent = msg || phase;
}

let noticeTimer = null;
function showNotice({ msg }) {
  const el = $('notice');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { el.hidden = true; }, 9000);
}

// ------------------------------------------------------------ playlists

function rebuildPlaylistPathSets() {
  playlistPathSets = new Map();
  if (!dataset || !dataset.paths) return;
  const pathIdx = new Map();
  for (let i = 0; i < dataset.paths.length; i++) pathIdx.set(dataset.paths[i], i);
  for (const pl of playlists) {
    const s = new Set();
    for (const p of pl.paths) if (pathIdx.has(p)) s.add(p);
    playlistPathSets.set(pl.id, s);
  }
}

function askName({ title, initial = '', confirmLabel = 'Create', cancelLabel = 'Cancel', hideInput = false }) {
  return new Promise((resolve) => {
    const overlay = $('nameDialog');
    const input = $('nameDialogInput');
    const ok = $('nameDialogOk');
    const cancel = $('nameDialogCancel');
    $('nameDialogTitle').textContent = title;
    ok.textContent = confirmLabel;
    cancel.textContent = cancelLabel;
    input.value = initial;
    input.hidden = hideInput;
    overlay.hidden = false;

    const finish = (value) => {
      overlay.hidden = true;
      input.hidden = false;
      overlay.removeEventListener('click', onOverlay);
      cancel.removeEventListener('click', onCancel);
      ok.removeEventListener('click', onOk);
      input.removeEventListener('keydown', onKey);
      document.removeEventListener('keydown', onEsc, true);
      resolve(value);
    };
    const onCancel = () => finish(null);
    const onOk = () => finish(input.value);
    const onOverlay = (e) => { if (e.target === overlay) onCancel(); };
    const onKey = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); onOk(); }
    };
    const onEsc = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    };

    overlay.addEventListener('click', onOverlay);
    cancel.addEventListener('click', onCancel);
    ok.addEventListener('click', onOk);
    input.addEventListener('keydown', onKey);
    document.addEventListener('keydown', onEsc, true);
    requestAnimationFrame(() => { if (!hideInput) { input.focus(); input.select(); } });
  });
}

function bindPlaylistControls() {
  $('newPlaylist').addEventListener('click', async () => {
    const name = await askName({ title: 'Playlist name', initial: '', confirmLabel: 'Create' });
    if (name === null) return;
    playlists = await api.playlistsCreate(name.trim() || 'Untitled');
    renderPlaylists();
  });
}

function renderPlaylists() {
  const ul = $('playlistList');
  ul.replaceChildren();
  $('playlistEmptyHint').hidden = playlists.length > 0;
  playlists.forEach((pl) => {
    const li = document.createElement('li');
    li.className = 'pl-item' + (pl.id === activePlaylistId ? ' active' : '');
    const name = document.createElement('span');
    name.className = 'pl-name';
    name.textContent = pl.name;
    name.title = `${pl.name} (${pl.paths.length} samples)`;
    name.addEventListener('click', () => togglePlaylistFilter(pl.id));
    const count = document.createElement('span');
    count.className = 'pl-count';
    count.textContent = String(pl.paths.length);
    const x = document.createElement('span');
    x.className = 'pl-x';
    x.textContent = '\u2715';
    x.title = 'Delete playlist';
    x.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (activePlaylistId === pl.id) activePlaylistId = null;
      playlists = await api.playlistsDelete(pl.id);
      if (activePlaylistId && !playlists.find((p) => p.id === activePlaylistId)) activePlaylistId = null;
      renderPlaylists();
      restyle();
      refreshList(true);
    });
    li.append(name, count, x);
    makePlaylistDropTarget(li, pl);
    ul.appendChild(li);
  });
  renderPlaylistDetail();
}

// Accept a sample dragged out of the map/list (OS drag) dropped onto a playlist.
function makePlaylistDropTarget(el, pl) {
  el.addEventListener('dragover', (e) => {
    if (!osDragPath) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    el.classList.add('drop-target');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
  el.addEventListener('drop', async (e) => {
    el.classList.remove('drop-target');
    if (!osDragPath) return;
    e.preventDefault();
    // prefer the path Electron reports on the dropped File; fall back to the
    // path recorded when the drag started
    let p = osDragPath;
    try {
      if (e.dataTransfer.files.length && e.dataTransfer.files[0].path) p = e.dataTransfer.files[0].path;
    } catch { /* keep fallback */ }
    osDragPath = null;
    if (!dataset || !dataset.paths.includes(p)) return;
    const paths = selectedPaths.has(p)
      ? [...selectedPaths].filter((x) => dataset.paths.includes(x))
      : [p];
    playlists = await api.playlistsAdd(pl.id, paths);
    rebuildPlaylistPathSets();
    renderPlaylists();
    const msg = paths.length > 1
      ? `Added ${paths.length} samples to "${pl.name}"`
      : `Added "${p.split(/[\\/]/).pop()}" to "${pl.name}"`;
    showNotice({ msg });
  });
}

// Detail view for the selected playlist: reorderable tracks, play-all, remove.
function renderPlaylistDetail() {
  const box = $('playlistDetail');
  const pl = playlists.find((p) => p.id === activePlaylistId);
  if (!pl) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.replaceChildren();

  const head = document.createElement('div');
  head.className = 'pl-detail-head';
  const title = document.createElement('span');
  title.className = 'pl-detail-name';
  title.textContent = pl.name;
  title.title = 'Double-click to rename';
  title.addEventListener('dblclick', async () => {
    const next = await askName({ title: 'Rename playlist', initial: pl.name, confirmLabel: 'Rename' });
    if (next === null) return;
    playlists = await api.playlistsRename(pl.id, next.trim() || pl.name);
    renderPlaylists();
  });
  const play = document.createElement('button');
  play.className = 'pl-play';
  play.type = 'button';
  play.textContent = '▶ Play all';
  play.disabled = !pl.paths.length;
  play.addEventListener('click', () => playPlaylist(pl));
  head.append(title, play);
  box.appendChild(head);

  if (!pl.paths.length) {
    const hint = document.createElement('div');
    hint.className = 'hint pl-empty-hint';
    hint.textContent = 'Empty. Drag samples here, or right-click any sample → Add to playlist.';
    makePlaylistDropTarget(hint, pl);
    box.appendChild(hint);
    return;
  }

  const pathToIdx = new Map();
  if (dataset && dataset.paths) {
    for (let i = 0; i < dataset.paths.length; i++) pathToIdx.set(dataset.paths[i], i);
  }

  const ol = document.createElement('ol');
  ol.className = 'pl-tracks';
  let dragFrom = -1;

  pl.paths.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = 'pl-track';
    li.draggable = true;
    const idx = pathToIdx.has(p) ? pathToIdx.get(p) : -1;
    if (idx < 0) li.classList.add('missing');
    if (idx >= 0 && idx === playingIdx) li.classList.add('playing');

    const num = document.createElement('span');
    num.className = 'pl-track-n';
    num.textContent = String(i + 1);
    const nm = document.createElement('span');
    nm.className = 'pl-track-name';
    nm.textContent = idx >= 0 ? dataset.names[idx] : p.split(/[\\/]/).pop();
    nm.title = p;
    if (idx >= 0) nm.addEventListener('click', () => handleClick(idx));
    const rm = document.createElement('span');
    rm.className = 'pl-track-x';
    rm.textContent = '✕';
    rm.title = 'Remove from playlist';
    rm.addEventListener('click', async (e) => {
      e.stopPropagation();
      playlists = await api.playlistsRemove(pl.id, p);
      rebuildPlaylistPathSets();
      renderPlaylists();
      restyle();
      refreshList(true);
    });

    li.addEventListener('dragstart', (e) => {
      dragFrom = i;
      li.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(i));
    });
    li.addEventListener('dragend', () => {
      dragFrom = -1;
      li.classList.remove('dragging');
      ol.querySelectorAll('.drop-target').forEach((n) => n.classList.remove('drop-target'));
    });
    li.addEventListener('dragover', (e) => {
      if (dragFrom < 0) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      li.classList.add('drop-target');
    });
    li.addEventListener('dragleave', () => li.classList.remove('drop-target'));
    li.addEventListener('drop', async (e) => {
      e.preventDefault();
      li.classList.remove('drop-target');
      const from = dragFrom;
      dragFrom = -1;
      if (from < 0 || from === i) return;
      playlists = await api.playlistsReorder(pl.id, from, i);
      renderPlaylists();
    });

    li.append(num, nm, rm);
    ol.appendChild(li);
  });
  box.appendChild(ol);
}

function togglePlaylistFilter(id) {
  if (activePlaylistId === id) activePlaylistId = null;
  else activePlaylistId = id;
  renderPlaylists();
  restyle();
  refreshList(true);
  if (params.view === 'map') starmap.fit();
}

async function toggleFavorite(idx) {
  if (!dataset || idx < 0 || idx >= dataset.paths.length) return;
  const paths = affectedPaths(idx);
  if (!paths.length) return;
  const favSet = playlistPathSets.get('pl_favorites');
  const isFav = favSet && favSet.has(dataset.paths[idx]);
  if (isFav) {
    playlists = await api.playlistsRemove('pl_favorites', paths);
    showNotice({
      msg: paths.length > 1
        ? `Removed ${paths.length} samples from favorites`
        : `Removed "${dataset.names[idx]}" from favorites`,
    });
  } else {
    playlists = await api.playlistsAdd('pl_favorites', paths);
    showNotice({
      msg: paths.length > 1
        ? `Added ${paths.length} samples to favorites`
        : `Added "${dataset.names[idx]}" to favorites`,
    });
  }
  rebuildPlaylistPathSets();
  renderPlaylists();
  restyle();
  refreshList(false);
}

function formatTrim(sec) {
  if (sec < 1) return `${Math.max(1, Math.round(sec * 1000))} ms`;
  return `${sec.toFixed(2)} s`;
}

function sliceQuant(buf, keepSec) {
  const frames = Math.round(keepSec * buf.sampleRate);
  const end = Math.max(1, Math.min(buf.length, frames));
  if (end >= buf.length) return null;
  const channels = [];
  for (let c = 0; c < buf.numberOfChannels; c++) {
    channels.push(buf.getChannelData(c).slice(0, end));
  }
  return channels;
}

// Check two samples. If their lengths are almost 1:1, 2:1, 4:1, 8:1…,
// cut the tails so the kept audio is that ratio exactly. Originals stay.
async function trimPairToQuant(paths) {
  if (!dataset || sectionSaving) return;
  if (!paths || paths.length !== 2) {
    showNotice({ msg: 'Check two samples to trim them to a quant pair.' });
    return;
  }
  const idxA = dataset.paths.indexOf(paths[0]);
  const idxB = dataset.paths.indexOf(paths[1]);
  if (idxA < 0 || idxB < 0) return;
  const nameA = dataset.names[idxA];
  const nameB = dataset.names[idxB];
  let bufA;
  let bufB;
  try {
    bufA = await loadAudioBuffer(idxA);
    bufB = await loadAudioBuffer(idxB);
  } catch (e) {
    showNotice({ msg: `Couldn't read the pair: ${e.message}` });
    return;
  }
  const plan = SectionEditor.quantPair(bufA.duration, bufB.duration);
  if (!plan) {
    showNotice({ msg: 'Those samples are too short to quantize.' });
    return;
  }
  if (!plan.ok) {
    const measured = plan.measured.toFixed(2);
    showNotice({ msg: `These aren't close to a 1:1, 2:1, 4:1, or 8:1 pair (they're ${measured}:1).` });
    return;
  }
  const trimA = bufA.duration - plan.keepA;
  const trimB = bufB.duration - plan.keepB;
  if (trimA < 0.001 && trimB < 0.001) {
    showNotice({ msg: `Already a ${plan.ratio}:1 pair.` });
    return;
  }
  const bits = [];
  if (trimA >= 0.001) bits.push(`${formatTrim(trimA)} off "${nameA}"`);
  if (trimB >= 0.001) bits.push(`${formatTrim(trimB)} off "${nameB}"`);
  const ok = await askName({
    title: `Trim to a ${plan.ratio}:1 pair? ${bits.join(', ')}. Starts stay put. Originals stay.`,
    confirmLabel: 'Trim',
    hideInput: true,
  });
  if (ok == null) return;

  const jobs = [
    [paths[0], nameA, bufA, plan.keepA],
    [paths[1], nameB, bufB, plan.keepB],
  ];
  sectionSaving = true;
  try {
    if (playingIdx === idxA || playingIdx === idxB) stopAudio();
    const saved = [];
    for (const [path, name, buf, keepSec] of jobs) {
      const channels = sliceQuant(buf, keepSec);
      if (!channels) continue;
      const result = await api.saveSection({
        path,
        mode: 'copy',
        fileName: SectionEditor.quantFileName(name, plan.ratio, dataset.names),
        sampleRate: buf.sampleRate,
        channels,
      });
      if (result && result.name) saved.push(result.name);
    }
    const listed = saved.map((n) => `"${n}"`).join(' and ');
    showNotice({
      msg: saved.length
        ? `Trimmed to ${plan.ratio}:1. Saved ${listed}. Originals are unchanged.`
        : `Already a ${plan.ratio}:1 pair.`,
    });
  } catch (e) {
    showNotice({ msg: `Couldn't trim the pair: ${e.message}` });
  } finally {
    sectionSaving = false;
  }
}

// ---- context menu (right-click on map or list) ----

let ctxMenuIdx = -1;

function bindContextMenu() {
  document.addEventListener('click', (e) => {
    const m = $('ctxMenu');
    if (m && !m.hidden && !m.contains(e.target)) m.hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('ctxMenu').hidden = true;
  });
}

function showContextMenu(idx, x, y) {
  if (!dataset || idx < 0) return;
  const menu = $('ctxMenu');
  ctxMenuIdx = idx;

  const paths = affectedPaths(idx);
  const items = [];
  const addLabel = paths.length > 1 ? `Add ${paths.length} samples to playlist\u2026` : 'Add to playlist\u2026';
  items.push({ label: addLabel, submenu: playlists.length ? playlists.map((pl) => ({
    label: `${pl.name} (${pl.paths.length})`,
    action: async () => {
      playlists = await api.playlistsAdd(pl.id, paths);
      rebuildPlaylistPathSets();
      renderPlaylists();
      const msg = paths.length > 1
        ? `Added ${paths.length} samples to "${pl.name}"`
        : `Added "${dataset.names[idx]}" to "${pl.name}"`;
      showNotice({ msg });
    },
  })) : [{ label: 'No playlists yet', disabled: true }] });

  // If in a playlist filter view, offer "Remove from this playlist"
  if (activePlaylistId) {
    const pl = playlists.find((p) => p.id === activePlaylistId);
    if (pl) {
      const inPl = paths.filter((p) => pl.paths.includes(p));
      if (inPl.length) {
        const label = inPl.length > 1 ? `Remove ${inPl.length} samples from "${pl.name}"` : `Remove from "${pl.name}"`;
        items.push({ label, action: async () => {
          playlists = await api.playlistsRemove(pl.id, inPl);
          rebuildPlaylistPathSets();
          renderPlaylists();
          restyle();
          refreshList(true);
          showNotice({ msg: inPl.length > 1 ? `Removed ${inPl.length} samples from "${pl.name}"` : `Removed from "${pl.name}"` });
        }});
      }
    }
  }

  // Play as playlist (if in a playlist view)
  if (activePlaylistId) {
    const pl = playlists.find((p) => p.id === activePlaylistId);
    if (pl && pl.paths.length > 1) {
      items.push({ label: `\u25B6 Play "${pl.name}" sequentially`, action: () => playPlaylist(pl) });
    }
  }

  items.push({ label: 'Edit section', action: () => openSectionEditor(idx) });
  if (paths.length === 2) {
    items.push({
      label: 'Trim to quant',
      action: () => trimPairToQuant(paths),
    });
  }
  items.push({
    label: paths.length > 1 ? `Exclude ${paths.length} samples from library` : 'Exclude from library',
    action: () => excludeSamples(paths),
  });
  items.push({
    label: paths.length > 1 ? `Transcribe lyrics (${paths.length})` : 'Transcribe lyrics',
    action: () => transcribeSamples(paths),
  });
  items.push({ label: 'Show in Explorer', action: () => api.reveal(dataset.paths[idx]) });

  // build menu DOM
  menu.replaceChildren();
  for (const item of items) {
    const el = document.createElement('div');
    el.className = 'ctx-item' + (item.disabled ? ' disabled' : '');
    el.textContent = item.label;
    if (!item.disabled && item.action) {
      el.addEventListener('click', () => { menu.hidden = true; item.action(); });
    }
    if (item.submenu) {
      const sub = document.createElement('div');
      sub.className = 'ctx-submenu';
      for (const subItem of item.submenu) {
        const subEl = document.createElement('div');
        subEl.className = 'ctx-item' + (subItem.disabled ? ' disabled' : '');
        subEl.textContent = subItem.label;
        if (!subItem.disabled && subItem.action) {
          subEl.addEventListener('click', () => { menu.hidden = true; subItem.action(); });
        }
        sub.appendChild(subEl);
      }
      el.classList.add('has-sub');
      el.appendChild(sub);
    }
    menu.appendChild(el);
  }

  menu.hidden = false;
  // position: clamp to viewport
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const vw = window.innerWidth, vh = window.innerHeight;
  let mx = x, my = y;
  if (mx + mw > vw - 4) mx = vw - mw - 4;
  if (my + mh > vh - 4) my = vh - mh - 4;
  menu.style.left = `${mx}px`;
  menu.style.top = `${my}px`;
}

// ---- sequential playlist playback ----

function sectionForIdx(idx) {
  if (!dataset || !Number.isFinite(idx) || idx < 0 || idx >= dataset.n) return null;
  const path = dataset.paths[idx];
  if (path === sectionEditPath && sectionDraft && params && params.view === 'editor') return sectionDraft;
  return sectionByPath.get(path) || null;
}

function sectionBounds(idx, duration) {
  const sec = sectionForIdx(idx);
  if (!sec) return null;
  return { ...sec, ...SectionEditor.sectionSeconds(sec.start, sec.end, duration) };
}

function loadDraft(path) {
  const applied = sectionByPath.get(path);
  const clean = applied ? SectionEditor.normalizeSection(applied) : null;
  sectionDraft = clean || { start: 0.25, end: 0.75, loop: true, rate: 1 };
  sectionDraftDirty = false;
}

function ensureDraft() {
  if (!sectionEditPath) return null;
  if (!sectionDraft) loadDraft(sectionEditPath);
  return sectionDraft;
}

function ensureSection(path) {
  if (path && path === sectionEditPath) return ensureDraft();
  return sectionByPath.get(path) || null;
}

function markDraftDirty() {
  sectionDraftDirty = true;
}

async function confirmBoundaries() {
  if (!sectionDraftDirty || !sectionEditPath || !sectionDraft) return;
  const path = sectionEditPath;
  const draft = {
    start: sectionDraft.start,
    end: sectionDraft.end,
    loop: !!sectionDraft.loop,
    rate: sectionDraft.rate,
  };
  sectionDraftDirty = false;
  const idx = dataset ? dataset.paths.indexOf(path) : -1;
  const name = idx >= 0 ? dataset.names[idx] : 'this sample';
  const ok = await askName({
    title: `Apply these boundaries to "${name}" in the library?`,
    confirmLabel: 'Apply',
    cancelLabel: "Don't apply",
    hideInput: true,
  });
  if (ok == null) return;
  const clean = SectionEditor.normalizeSection(draft);
  if (!clean) return;
  sectionByPath.set(path, clean);
  try {
    await api.setSection(path, clean);
  } catch (e) {
    showNotice({ msg: `Couldn't save boundaries: ${e.message}` });
  }
}

async function openSectionEditor(idx) {
  if (!dataset || !Number.isFinite(idx) || idx < 0 || idx >= dataset.n) return;
  setFocus(idx);
  const path = dataset.paths[idx];
  if (params && params.view === 'editor' && sectionEditPath === path) {
    syncSectionChrome();
    return;
  }
  if (params && params.view === 'editor' && sectionEditPath && sectionEditPath !== path) {
    await confirmBoundaries();
    sectionDraft = null;
    sectionDraftDirty = false;
  }
  sectionEditPath = path;
  loadDraft(path);
  if (!params || params.view !== 'editor') applyView('editor', false);
  else syncSectionChrome();
}

function closeSectionEditor() {
  sectionDrag = null;
  if (params && params.view === 'editor') setView('list');
}

function syncSectionChrome() {
  const editor = $('sectionEditor');
  if (!editor) return;
  const onEditor = !!(params && params.view === 'editor');
  const haveSample = !!(onEditor && sectionEditPath && dataset && dataset.paths
    && dataset.paths.includes(sectionEditPath));
  editor.hidden = !onEditor;
  const empty = $('seEmpty');
  if (empty) empty.hidden = !onEditor || haveSample;
  const wave = $('seWave');
  const controls = editor.querySelector('.se-controls');
  if (wave) wave.hidden = !haveSample;
  if (controls) controls.hidden = !haveSample;
  StemPanel.sync(haveSample ? sectionEditPath : null);
  if (haveSample) syncSectionEditor();
  else if (onEditor) {
    $('seTitle').textContent = 'Editor';
    $('seTimes').textContent = '';
  }
}

function syncSectionEditor() {
  if (!sectionEditPath || !$('sectionEditor') || $('sectionEditor').hidden) return;
  const idx = dataset ? dataset.paths.indexOf(sectionEditPath) : -1;
  if (idx < 0) return;
  const sec = ensureSection(sectionEditPath);
  $('seTitle').textContent = dataset.names[idx];
  const dur = Number(dataset.features.duration[idx]) || 0;
  const bounds = SectionEditor.sectionSeconds(sec.start, sec.end, dur);
  const len = Math.max(0, bounds.endSec - bounds.startSec);
  $('seTimes').textContent = dur
    ? `${formatDur(bounds.startSec)} – ${formatDur(bounds.endSec)} · ${formatDur(len)}`
    : '—';
  $('seLoop').checked = !!sec.loop;
  const rate = $('seRate');
  if (document.activeElement !== rate) rate.value = String(Math.round(SectionEditor.clampRate(sec.rate) * 100));
  $('seRateVal').textContent = SectionEditor.formatRate(sec.rate);
  syncEditorVolume();
  const trim = SectionEditor.isTrimFraction(sec.start, sec.end);
  $('seSave').disabled = !trim;
  $('seSaveAs').disabled = !trim;
  syncTransportButtons();
  drawSectionWave();
}

// The editor's volume is the sample's own saved volume, the same one the list's edit mode sets.
function syncEditorVolume() {
  const slider = $('seVol');
  if (!slider || !sectionEditPath || !dataset) return;
  const idx = dataset.paths.indexOf(sectionEditPath);
  if (idx < 0) return;
  const pct = Math.round(sampleVolume(idx) * 100);
  if (document.activeElement !== slider) slider.value = String(pct);
  $('seVolVal').textContent = `${pct}%`;
}

function drawSectionWave() {
  const canvas = $('seWave');
  if (!canvas || !sectionEditPath || $('sectionEditor').hidden) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = 'rgba(26, 20, 14, 0.9)';
  ctx.fillRect(0, 0, w, h);
  const idx = dataset ? dataset.paths.indexOf(sectionEditPath) : -1;
  const sec = sectionDraft;
  const mid = h / 2;
  ctx.fillStyle = '#ffc107';
  if (idx >= 0 && dataset.peaks) {
    const off = idx * PEAK_BINS;
    const barW = w / PEAK_BINS;
    for (let i = 0; i < PEAK_BINS; i++) {
      const amp = (dataset.peaks[off + i] || 0) / 255;
      const bh = Math.max(1, amp * (h * 0.86));
      ctx.globalAlpha = 0.45 + amp * 0.55;
      ctx.fillRect(i * barW, mid - bh / 2, Math.max(1, barW - 0.6), bh);
    }
  } else {
    ctx.fillRect(0, mid - 1, w, 2);
  }
  ctx.globalAlpha = 1;
  if (sec) {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.fillRect(0, 0, sec.start * w, h);
    ctx.fillRect(sec.end * w, 0, Math.max(0, 1 - sec.end) * w, h);
    ctx.fillStyle = 'rgba(255, 193, 7, 0.16)';
    ctx.fillRect(sec.start * w, 0, Math.max(0, sec.end - sec.start) * w, h);
    ctx.fillStyle = '#fff6ea';
    ctx.fillRect(Math.round(sec.start * w), 0, 2, h);
    ctx.fillRect(Math.max(0, Math.round(sec.end * w) - 1), 0, 2, h);
  }
  if (idx >= 0 && idx === playingIdx && (playBuf || scrubFrac != null || playPending)) {
    let frac = 0;
    if (scrubFrac != null) frac = scrubFrac;
    else if (playBuf && playBuf.duration > 0) frac = currentPlaySec() / playBuf.duration;
    frac = Math.min(1, Math.max(0, frac));
    ctx.fillStyle = '#fff6ea';
    ctx.fillRect(Math.max(0, Math.round(frac * w) - 1), 0, 2, h);
  }
}

function sectionEventFrac(e) {
  const rect = $('seWave').getBoundingClientRect();
  return ListControls.scrubFraction(e.clientX - rect.left, rect.width);
}

function sectionEdgeAt(e) {
  const sec = sectionEditPath && sectionDraft;
  const rect = $('seWave').getBoundingClientRect();
  if (!sec || rect.width <= 0) return null;
  const x = e.clientX - rect.left;
  if (Math.abs(x - sec.start * rect.width) <= 8) return 'start';
  if (Math.abs(x - sec.end * rect.width) <= 8) return 'end';
  return null;
}

function applySectionToPlaying() {
  const idx = dataset ? dataset.paths.indexOf(sectionEditPath) : -1;
  if (idx < 0 || playingIdx !== idx || !playBuf || playPending) return;
  const frac = playBuf.duration ? currentPlaySec() / playBuf.duration : 0;
  seekPlayback(frac);
}

let sectionRateAt = 0;
let sectionRateTimer = 0;

function bindSectionEditor() {
  StemPanel.init();
  const canvas = $('seWave');
  canvas.addEventListener('pointerdown', (e) => {
    if (!sectionEditPath || e.button !== 0) return;
    e.preventDefault();
    const sec = ensureSection(sectionEditPath);
    const edge = sectionEdgeAt(e);
    sectionDrag = {
      mode: edge || 'range',
      anchor: edge === 'start' ? sec.end : sec.start,
      origin: sectionEventFrac(e),
      moved: false,
      x: e.clientX,
    };
    try { canvas.setPointerCapture(e.pointerId); } catch { /* already released */ }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!sectionDrag || !sectionEditPath) {
      const edge = sectionEdgeAt(e);
      canvas.style.cursor = edge ? 'ew-resize' : 'crosshair';
      return;
    }
    if (!sectionDrag.moved && Math.abs(e.clientX - sectionDrag.x) < 4) return;
    sectionDrag.moved = true;
    const frac = sectionEventFrac(e);
    const sec = ensureSection(sectionEditPath);
    const idx = dataset.paths.indexOf(sectionEditPath);
    const min = SectionEditor.minSpanFraction(dataset.features.duration[idx]);
    let next;
    if (sectionDrag.mode === 'start') next = SectionEditor.sectionFromDrag(frac, sectionDrag.anchor, min);
    else if (sectionDrag.mode === 'end') next = SectionEditor.sectionFromDrag(sectionDrag.anchor, frac, min);
    else next = SectionEditor.sectionFromDrag(sectionDrag.origin, frac, min);
    sec.start = next.start;
    sec.end = next.end;
    markDraftDirty();
    syncSectionEditor();
  });
  const endDrag = () => {
    if (!sectionDrag) return;
    const drag = sectionDrag;
    sectionDrag = null;
    if (!sectionEditPath) return;
    if (!drag.moved) {
      const idx = dataset.paths.indexOf(sectionEditPath);
      if (idx >= 0) startPlayback(idx, drag.origin);
      return;
    }
    applySectionToPlaying();
    syncSectionEditor();
    if (params && params.view === 'list') renderListWindow();
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  $('seClose').addEventListener('click', () => closeSectionEditor());
  $('sePlay').addEventListener('click', () => {
    const idx = dataset ? dataset.paths.indexOf(sectionEditPath) : -1;
    if (idx < 0) return;
    const sec = ensureSection(sectionEditPath);
    startPlayback(idx, sec.start, 'section');
  });
  $('seLoop').addEventListener('change', () => {
    if (!sectionEditPath) return;
    ensureSection(sectionEditPath).loop = $('seLoop').checked;
    markDraftDirty();
    applySectionToPlaying();
    if (params && params.view === 'list') renderListWindow();
  });
  $('seVol').addEventListener('input', () => {
    if (!sectionEditPath) return;
    setSampleVolumes([sectionEditPath], parseInt($('seVol').value, 10) / 100);
  });
  $('seVol').addEventListener('change', () => flushVolumeSave());

  $('seRate').addEventListener('input', () => {
    if (!sectionEditPath) return;
    const sec = ensureSection(sectionEditPath);
    sec.rate = SectionEditor.clampRate(parseInt($('seRate').value, 10) / 100);
    markDraftDirty();
    $('seRateVal').textContent = SectionEditor.formatRate(sec.rate);
    const now = performance.now();
    const apply = () => {
      sectionRateAt = performance.now();
      applySectionToPlaying();
      if (params && params.view === 'list') renderListWindow();
    };
    if (now - sectionRateAt < 40) {
      if (!sectionRateTimer) sectionRateTimer = setTimeout(() => { sectionRateTimer = 0; apply(); }, 45);
      return;
    }
    apply();
  });
  $('seReset').addEventListener('click', () => {
    if (!sectionEditPath) return;
    const sec = ensureSection(sectionEditPath);
    sec.start = 0;
    sec.end = 1;
    sec.loop = false;
    sec.rate = 1;
    markDraftDirty();
    auditionMode = null;
    applySectionToPlaying();
    syncSectionEditor();
    if (params && params.view === 'list') renderListWindow();
  });
  $('sePause').addEventListener('click', () => pauseAudio());
  $('seStop').addEventListener('click', () => stopAudio());
  $('seMore').addEventListener('click', () => {
    const menu = $('seMoreMenu');
    menu.hidden = !menu.hidden;
    $('seMore').setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
  });
  document.addEventListener('click', (e) => {
    const menu = $('seMoreMenu');
    if (!menu || menu.hidden || e.target.closest('#seMore')) return;
    menu.hidden = true;
    $('seMore').setAttribute('aria-expanded', 'false');
  });
  $('seSave').addEventListener('click', () => {
    $('seMoreMenu').hidden = true;
    saveOpenSection('replace');
  });
  $('seSaveAs').addEventListener('click', () => saveOpenSection('copy'));
}

async function saveOpenSection(mode) {
  if (!dataset || !sectionEditPath || sectionSaving) return;
  const path = sectionEditPath;
  const idx = dataset.paths.indexOf(path);
  if (idx < 0) return;
  const sec = ensureSection(path);
  if (!SectionEditor.isTrimFraction(sec.start, sec.end)) {
    showNotice({ msg: 'Drag a shorter section before saving the cut.' });
    return;
  }
  const name = dataset.names[idx];
  let fileName = '';
  if (mode === 'copy') {
    const suggested = SectionEditor.cutFileName(name, dataset.names);
    const chosen = await askName({
      title: 'Save section as a new sample',
      initial: suggested,
      confirmLabel: 'Save',
    });
    if (chosen == null) return;
    fileName = chosen.trim() || suggested;
  } else {
    const ok = await askName({
      title: `Overwrite "${name}" with this section?`,
      confirmLabel: 'Replace',
      hideInput: true,
    });
    if (ok == null) return;
  }
  const previous = { start: sec.start, end: sec.end, loop: sec.loop, rate: sec.rate };
  sectionSaving = true;
  try {
    const buf = await loadAudioBuffer(idx);
    if (!SectionEditor.isTrim(sec.start, sec.end, buf.length)) {
      showNotice({ msg: 'Drag a shorter section before saving the cut.' });
      return;
    }
    const range = SectionEditor.frameRange(sec.start, sec.end, buf.length);
    const channels = [];
    for (let c = 0; c < buf.numberOfChannels; c++) {
      channels.push(buf.getChannelData(c).slice(range.startFrame, range.endFrame));
    }
    if (playingIdx === idx) stopAudio();
    const result = await api.saveSection({
      path,
      mode,
      fileName,
      sampleRate: buf.sampleRate,
      channels,
    });
    // A copy stays beside the original. A replace only moves the editor when the
    // file itself had to change extension (an mp3 cannot keep a wav payload).
    if (mode === 'replace') {
      const dest = (result && result.path) || path;
      sectionByPath.delete(path);
      if (dest !== path) sectionByPath.delete(dest);
      sectionEditPath = dest;
      sectionDraft = { start: 0.25, end: 0.75, loop: true, rate: 1 };
      sectionDraftDirty = false;
    }
    const label = (result && result.name) || name;
    const extra = result && result.warning ? ` Analysis warning: ${result.warning}` : '';
    showNotice({
      msg: mode === 'copy'
        ? `Saved "${label}". The original file is unchanged.${extra}`
        : `Replaced "${label}" with the cut.${extra}`,
    });
    syncSectionChrome();
    if (params && params.view === 'list') renderListWindow();
  } catch (e) {
    sec.start = previous.start;
    sec.end = previous.end;
    sec.loop = previous.loop;
    sec.rate = previous.rate;
    showNotice({ msg: `Couldn't save the section: ${e.message}` });
    syncSectionChrome();
  } finally {
    sectionSaving = false;
  }
}

function playPlaylist(pl) {
  if (!dataset || !pl.paths.length) return;
  const pathToIdx = new Map();
  for (let i = 0; i < dataset.paths.length; i++) pathToIdx.set(dataset.paths[i], i);
  const queue = pl.paths.map((p) => pathToIdx.get(p)).filter((i) => i != null && i >= 0);
  if (!queue.length) return;
  stopAudio();
  playlistPlayQueue = queue;
  playlistPlayPos = 0;
  handleClick(queue[0]);
}

init();

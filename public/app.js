'use strict';

/* Vanilla-JS frontend for the bulk image downloader.
 * Talks to the zero-dependency Node server in ../server.js:
 *   POST /api/scan        -> discover items (no download)
 *   POST /api/download    -> start a job, returns { jobId }
 *   GET  /api/jobs/:id    -> poll progress
 *   POST /api/jobs/:id/stop
 */

const $ = id => document.getElementById(id);

const state = {
  items: [],        // items returned by the last scan
  selected: new Set(),
  jobId: null,
  pollTimer: null,
  scanning: false,
  serverless: false, // true on Vercel: download returns a ZIP, no job polling
};

/* ----------------------------- helpers ----------------------------- */

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function collectOpts() {
  const n = (id, d) => {
    const v = Number($(id).value);
    return Number.isFinite(v) ? v : d;
  };
  return {
    concurrency: n('concurrency', 8),
    maxPages: n('maxPages', 40),
    maxScrolls: n('maxScrolls', 25),
    timeout: n('timeout', 30000),
    minKb: n('minKb', 0),
    maxKb: n('maxKb', 0),
    phash: $('phash').checked,
  };
}

function setHint(text) {
  $('modeHint').textContent = text;
}

/* ------------------------------ scan ------------------------------- */

async function scan() {
  if (state.scanning) return;
  const url = $('url').value.trim();
  if (!url) {
    setHint('Enter a URL first.');
    return;
  }

  state.scanning = true;
  $('scanBtn').disabled = true;
  $('scanBtn').classList.add('loading');
  setHint('Scanning… this can take a moment for pins, boards and profiles.');

  try {
    const data = await postJson('/api/scan', { url, ...collectOpts() });

    state.items = data.items || [];
    state.selected = new Set(state.items.map(it => it.index));

    $('resultsTitle').textContent = data.modeLabel || 'Results';
    $('resultsMeta').textContent =
      `${data.discovered} discovered · ${data.duplicates} already downloaded · ${state.items.length} new`;

    renderGrid();
    $('resultsCard').hidden = state.items.length === 0;
    setHint(
      state.items.length
        ? `Ready — ${state.items.length} new image(s). Pick the ones you want and download.`
        : 'No new images found (everything was already downloaded).'
    );
  } catch (err) {
    setHint('Scan failed: ' + err.message);
  } finally {
    state.scanning = false;
    $('scanBtn').disabled = false;
    $('scanBtn').classList.remove('loading');
  }
}

/* ------------------------------ grid ------------------------------- */

function renderGrid() {
  const grid = $('grid');
  grid.innerHTML = '';

  for (const item of state.items) {
    const tile = document.createElement('div');
    tile.className = 'tile' + (state.selected.has(item.index) ? ' selected' : '');
    tile.dataset.index = String(item.index);

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selected.has(item.index);
    cb.addEventListener('click', e => e.stopPropagation());
    cb.addEventListener('change', () => {
      if (cb.checked) state.selected.add(item.index);
      else state.selected.delete(item.index);
      tile.classList.toggle('selected', cb.checked);
    });

    const img = document.createElement('img');
    img.className = 'thumb';
    img.loading = 'lazy';
    img.alt = item.title || 'image';
    img.src = item.thumbnail || item.candidates[0] || '';

    const meta = document.createElement('div');
    meta.className = 'meta';
    const dim = document.createElement('span');
    dim.className = 'dim';
    dim.textContent = item.width && item.height ? `${item.width}×${item.height}` : (item.kind || '');
    const kind = document.createElement('span');
    kind.textContent = item.kind === 'main' ? 'main' : item.kind === 'related' ? 'related' : '';
    meta.append(dim, kind);

    tile.append(cb, img, meta);
    tile.addEventListener('click', () => {
      if (state.selected.has(item.index)) state.selected.delete(item.index);
      else state.selected.add(item.index);
      cb.checked = state.selected.has(item.index);
      tile.classList.toggle('selected', cb.checked);
    });

    grid.appendChild(tile);
  }
}

/* ---------------------------- download ----------------------------- */

async function download() {
  if (!state.selected.size) {
    setHint('Select at least one image.');
    return;
  }

  const items = state.items
    .filter(it => state.selected.has(it.index))
    .map(({ index, ...rest }) => rest);

  $('downloadBtn').disabled = true;
  $('downloadBtn').classList.add('loading');
  try {
    if (state.serverless) {
      await downloadAsZip(items);
    } else {
      const { jobId } = await postJson('/api/download', {
        url: $('url').value.trim(),
        items,
        ...collectOpts(),
      });
      state.jobId = jobId;
      $('jobCard').hidden = false;
      $('barFill').style.width = '0%';
      $('jobStats').innerHTML = 'Starting…';
      startPolling();
      $('jobCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  } catch (err) {
    setHint('Download failed to start: ' + err.message);
  } finally {
    $('downloadBtn').disabled = false;
    $('downloadBtn').classList.remove('loading');
  }
}

/* Vercel / serverless: no disk, no jobs — fetch all images as one ZIP. */
async function downloadAsZip(items) {
  setHint(`Preparing ZIP for ${items.length} image(s)… this can take a while.`);
  $('jobCard').hidden = false;
  $('barFill').style.width = '40%';
  $('jobStats').innerHTML = `<span>status <b>preparing</b></span><span>requested <b>${items.length}</b></span>`;

  const res = await fetch('/api/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: $('url').value.trim(), items, ...collectOpts() }),
  });

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${res.status}`);
  }

  const blob = await res.blob();
  const summary = JSON.parse(res.headers.get('X-Download-Summary') || '{}');

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'images.zip';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);

  $('barFill').style.width = '100%';
  $('jobStats').innerHTML =
    `<span>downloaded <b>${summary.downloaded}</b></span>` +
    `<span>duplicates <b>${summary.duplicatesSkipped}</b></span>` +
    `<span>failed <b>${summary.failed}</b></span>` +
    `<span>size <b>${summary.size}</b></span>`;
  setHint(`Saved ${summary.downloaded} image(s) as images.zip`);
}

/* ----------------------------- polling ----------------------------- */

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(pollJob, 800);
  pollJob();
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

async function pollJob() {
  if (!state.jobId) return;
  let job;
  try {
    job = await getJson('/api/jobs/' + state.jobId);
  } catch {
    return; // transient; keep polling
  }

  const pct = job.total ? Math.round((job.done / job.total) * 100) : 0;
  $('barFill').style.width = pct + '%';

  $('jobStats').innerHTML =
    `<span>status <b>${job.status}</b></span>` +
    `<span>stage <b>${job.stage}</b></span>` +
    `<span>progress <b>${job.done}/${job.total}</b></span>` +
    `<span>downloaded <b>${job.downloaded}</b></span>` +
    `<span>duplicates <b>${job.duplicates}</b></span>` +
    `<span>failed <b>${job.failed}</b></span>` +
    `<span>size <b>${job.size}</b></span>`;

  if (job.status === 'done' || job.status === 'stopped' || job.status === 'error') {
    stopPolling();
    if (job.error) setHint('Job error: ' + job.error);
    else if (job.outputDir) setHint('Saved to ' + job.outputDir);
  }
}

async function stopJob() {
  if (!state.jobId) return;
  try {
    await postJson('/api/jobs/' + state.jobId + '/stop', {});
  } catch (err) {
    setHint('Stop failed: ' + err.message);
  }
}

/* ------------------------------ wire ------------------------------- */

$('scanBtn').addEventListener('click', scan);
$('downloadBtn').addEventListener('click', download);
$('stopBtn').addEventListener('click', stopJob);
$('url').addEventListener('keydown', e => {
  if (e.key === 'Enter') scan();
});
$('selectAll').addEventListener('click', () => {
  state.selected = new Set(state.items.map(it => it.index));
  renderGrid();
});
$('selectNone').addEventListener('click', () => {
  state.selected.clear();
  renderGrid();
});

/* Detect serverless (Vercel): /api/jobs is absent, download returns a ZIP.
 * On Vercel there is no long-lived process, so the Stop button is hidden. */
(async function detectMode() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    state.serverless = !res.ok;
  } catch {
    state.serverless = true;
  }
  if (state.serverless && $('stopBtn')) $('stopBtn').hidden = true;
})();
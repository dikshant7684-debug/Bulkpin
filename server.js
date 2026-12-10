'use strict';

/**
 * Web server for pinterest-image-downloader.
 *
 * Zero external dependencies (Node built-ins only), matching the CLI.
 * Reuses src/pinterest.js (discovery), src/dedup.js (index),
 * src/downloader.js (fetch + validate), src/metadata.js (results).
 *
 * The TTY-specific Progress / StopButton classes are intentionally NOT used:
 * progress is a JSON-serializable job object and stop is an HTTP endpoint.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { HttpClient, UA } = require('./src/http');
const { detect, modeLabel, normalizePinterestUrl, resolveShortLink } = require('./src/detect');
const { PinterestExtractor } = require('./src/pinterest');
const { Downloader, saveImage } = require('./src/downloader');
const { DedupIndex, looksLikeHtml } = require('./src/dedup');
const { writeMetadata, writeReport } = require('./src/metadata');
const { slugify, ensureDir, formatBytes, nowISO } = require('./src/util');

const PORT = parseInt(process.env.PORT, 10) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DOWNLOADS_ROOT = path.join(ROOT, 'Downloads', 'Pinterest');
const INDEX_FILE = path.join(DOWNLOADS_ROOT, '.index.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
};

/* ------------------------------------------------------------------ */
/* Job registry                                                        */
/* ------------------------------------------------------------------ */

/** @type {Map<string, object>} */
const jobs = new Map();

function makeJob() {
  return {
    id: crypto.randomBytes(6).toString('hex'),
    status: 'running', // running | done | stopped | error
    stage: 'starting',
    total: 0,
    done: 0,
    downloaded: 0,
    duplicates: 0,
    failed: 0,
    bytes: 0,
    message: '',
    error: null,
    outputDir: null,
    report: null,
    startedAt: nowISO(),
    finishedAt: null,
    _stopped: false,
  };
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    total: job.total,
    done: job.done,
    downloaded: job.downloaded,
    duplicates: job.duplicates,
    failed: job.failed,
    bytes: job.bytes,
    size: formatBytes(job.bytes),
    message: job.message,
    error: job.error,
    outputDir: job.outputDir,
    report: job.report,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function sendJson(res, code, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, code, text) {
  const body = Buffer.from(String(text));
  res.writeHead(code, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/** Only ever serve files that live inside PUBLIC_DIR. */
function resolveStatic(urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const abs = path.join(PUBLIC_DIR, rel);
  if (!abs.startsWith(PUBLIC_DIR + path.sep) && abs !== PUBLIC_DIR) return null;
  return abs;
}

function serveStatic(res, abs) {
  fs.stat(abs, (err, stat) => {
    if (err || !stat.isFile()) return sendText(res, 404, 'Not found');
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(abs).pipe(res);
  });
}

function outputDirFor(mode, info, opts) {
  if (opts.outDir) return path.resolve(opts.outDir);
  switch (mode) {
    case 'pin':
    case 'pin_related':
      return path.join(DOWNLOADS_ROOT, `pin_${info.pinId}`);
    case 'search':
      return path.join(DOWNLOADS_ROOT, slugify(info.query || 'search'));
    case 'board':
      return path.join(DOWNLOADS_ROOT, slugify(info.boardSlug ? `${info.username}_${info.boardSlug}` : info.username));
    case 'profile':
      return path.join(DOWNLOADS_ROOT, slugify(info.username || 'profile'));
    default:
      return path.join(DOWNLOADS_ROOT, 'pinterest');
  }
}

function normalizeOpts(body) {
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    mode: typeof body.mode === 'string' && body.mode ? body.mode : 'auto',
    concurrency: Math.max(1, Math.min(32, num(body.concurrency, 8))),
    maxPages: Math.max(1, Math.min(200, num(body.maxPages, 40))),
    maxScrolls: Math.max(1, Math.min(200, num(body.maxScrolls, 25))),
    timeout: Math.max(5000, Math.min(120000, num(body.timeout, 30000))),
    retries: Math.max(0, Math.min(10, num(body.retries, 3))),
    phash: body.phash !== false,
    phashThreshold: Math.max(0, Math.min(32, num(body.phashThreshold, 8))),
    minKb: Math.max(0, num(body.minKb, 0)),
    maxKb: Math.max(0, num(body.maxKb, 0)),
    outDir: typeof body.outDir === 'string' && body.outDir ? body.outDir : null,
  };
}

function thumbnailFor(item) {
  const best = item.candidates && item.candidates.length ? item.candidates[0] : item.url;
  return best || null;
}

/* ------------------------------------------------------------------ */
/* Scan: discover images without downloading                           */
/* ------------------------------------------------------------------ */

async function handleScan(body) {
  const url = String(body.url || '').trim();
  if (!url) return { error: 'url is required' };
  const full = /^https?:\/\//i.test(url) ? url : 'https://' + url;
  const opts = normalizeOpts(body);

  const httpClient = new HttpClient({ timeout: opts.timeout, retries: opts.retries, userAgent: UA.crawler });
  let info = detect(full);

  if (info.mode === 'short') {
    const resolved = await resolveShortLink(httpClient, full);
    info = detect(resolved.url);
    if (!info.pinId) return { error: 'could not resolve short link', resolved: resolved.url };
  }

  const extractor = new PinterestExtractor(httpClient, {
    maxPages: opts.maxPages,
    maxScrolls: opts.maxScrolls,
    timeout: opts.timeout,
  });

  const items = [];
  let coverage = {};
  let boardName = null;

  const add = pin => {
    if (!pin || !pin.candidates || !pin.candidates.length) return;
    items.push({
      pinId: pin.pinId || null,
      url: pin.url || null,
      normalizedUrl: pin.pinId ? `https://www.pinterest.com/pin/${pin.pinId}/` : pin.imageUrl,
      candidates: pin.candidates,
      kind: pin.kind || 'related',
      title: pin.title || '',
      description: pin.description || '',
      boardName: pin.boardName || boardName || null,
      username: pin.username || null,
      width: pin.width || null,
      height: pin.height || null,
      thumbnail: thumbnailFor(pin),
    });
  };

  if (info.mode === 'pin') {
    const res = await extractor.extractPin(info.pinId, { includeRelated: true });
    coverage = res.coverage;
    if (res.main) {
      res.main.kind = 'main';
      add(res.main);
    }
    for (const r of res.related || []) add(r);
  } else if (info.mode === 'search') {
    const res = await extractor.extractSearch(info.query, { scope: info.scope });
    coverage = res.coverage;
    for (const pin of res.pins) add(pin);
  } else if (info.mode === 'board') {
    const res = await extractor.extractBoard(info.username, info.boardSlug);
    coverage = res.coverage;
    boardName = res.boardName;
    for (const pin of res.pins) add(pin);
  } else if (info.mode === 'profile') {
    const res = await extractor.extractProfile(info.username);
    coverage = res.coverage;
    for (const pin of res.pins) add(pin);
  } else {
    return { error: `unsupported url for scanning (mode: ${info.mode})` };
  }

  // Pre-download dedup so the UI only shows genuinely new images.
  const index = new DedupIndex(INDEX_FILE, { phashEnabled: opts.phash, phashThreshold: opts.phashThreshold });
  const fresh = [];
  let duplicates = 0;
  for (const item of items) {
    const dup = index.check({ pinId: item.pinId, url: item.normalizedUrl });
    if (dup) {
      duplicates++;
      continue;
    }
    fresh.push(item);
  }

  return {
    url: full,
    normalizedUrl: normalizePinterestUrl(full),
    mode: info.mode,
    modeLabel: modeLabel(info.mode),
    boardName,
    coverage,
    discovered: items.length,
    duplicates,
    items: fresh.map((it, i) => ({ index: i, ...it })),
  };
}

/* ------------------------------------------------------------------ */
/* Download: run a bulk job over selected items                        */
/* ------------------------------------------------------------------ */

async function runJob(job, body) {
  const opts = normalizeOpts(body);
  const items = Array.isArray(body.items) ? body.items : [];

  const httpClient = new HttpClient({ timeout: opts.timeout, retries: opts.retries, userAgent: UA.crawler });
  const extractor = new PinterestExtractor(httpClient, {
    maxPages: opts.maxPages,
    maxScrolls: opts.maxScrolls,
    timeout: opts.timeout,
  });

  const sourceUrl = String(body.url || '');
  const info = detect(/^https?:\/\//i.test(sourceUrl) ? sourceUrl : 'https://' + sourceUrl);
  const outDir = outputDirFor(info.mode === 'website' ? 'website' : info.mode, info, opts);
  ensureDir(outDir);
  job.outputDir = outDir;

  const index = new DedupIndex(INDEX_FILE, { phashEnabled: opts.phash, phashThreshold: opts.phashThreshold });
  const downloader = new Downloader(httpClient, {
    concurrency: opts.concurrency,
    minBytes: opts.minKb ? opts.minKb * 1024 : 0,
    maxBytes: opts.maxKb ? opts.maxKb * 1024 : 0,
    phashEnabled: opts.phash,
    userAgent: UA.desktop,
  });

  const imagesDir = path.join(outDir, 'images');
  const mainDir = path.join(outDir, 'main');
  const relatedDir = path.join(outDir, 'related');
  ensureDir(imagesDir);

  const downloaded = [];
  const failures = [];
  let duplicates = 0;

  job.stage = 'downloading';
  job.total = items.length;

  await downloader.run(items, (item, result) => {
    if (job._stopped) downloader.stop();

    if (!result.ok) {
      job.failed++;
      failures.push({ pinId: item.pinId, url: item.url, errors: result.errors });
      job.done++;
      return;
    }

    const dup = index.check({ pinId: item.pinId, url: item.normalizedUrl, hash: result.hash, phash: result.phash });
    if (dup) {
      duplicates++;
      job.duplicates++;
      job.done++;
      return;
    }

    const baseName = item.pinId ? item.pinId : 'img_' + result.hash.substring(0, 12);
    const file = saveImage(imagesDir, result, baseName);
    index.add({
      pinId: item.pinId,
      url: item.normalizedUrl,
      hash: result.hash,
      phash: result.phash,
      file: path.relative(outDir, file),
    });

    if (item.kind === 'main' || item.kind === 'related') {
      const targetDir = item.kind === 'main' ? mainDir : relatedDir;
      ensureDir(targetDir);
      try {
        fs.linkSync(file, path.join(targetDir, path.basename(file)));
      } catch {
        try {
          fs.copyFileSync(file, path.join(targetDir, path.basename(file)));
        } catch {
          /* ignore */
        }
      }
    }

    job.downloaded++;
    job.bytes += result.bytes;
    job.done++;
    downloaded.push({
      pinId: item.pinId,
      pinUrl: item.url,
      imageUrl: result.url,
      file: path.relative(outDir, file),
      bytes: result.bytes,
      size: formatBytes(result.bytes),
      mime: result.mime,
      sha256: result.hash,
      perceptualHash: result.phash ? result.phash.value : null,
      title: item.title,
      description: item.description,
      boardName: item.boardName,
      username: item.username,
      width: item.width,
      height: item.height,
      kind: item.kind,
      downloadedAt: nowISO(),
    });
  });

  index.save();

  const report = {
    sourceUrl: sourceUrl,
    normalizedUrl: normalizePinterestUrl(sourceUrl),
    mode: info.mode,
    outputDir: outDir,
    pinsDiscovered: items.length,
    uniqueImagesDownloaded: job.downloaded,
    duplicatesSkipped: duplicates,
    failedDownloads: job.failed,
    stoppedByUser: job._stopped,
    failures,
    requests: extractor.stats ? extractor.stats.requests : undefined,
    finishedAt: nowISO(),
  };

  writeMetadata(outDir, downloaded);
  writeReport(outDir, report);

  job.report = report;
  job.status = job._stopped ? 'stopped' : 'done';
  job.stage = 'finished';
  job.finishedAt = nowISO();
  if (job._stopped) downloader.stop();
}

/* ------------------------------------------------------------------ */
/* HTTP routing                                                        */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && (pathname === '/' || !pathname.startsWith('/api/'))) {
      const abs = resolveStatic(pathname);
      if (!abs) return sendText(res, 403, 'Forbidden');
      return serveStatic(res, abs);
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, version: '2.0.0', jobs: jobs.size, downloads: DOWNLOADS_ROOT });
    }

    if (req.method === 'POST' && pathname === '/api/scan') {
      const body = await readBody(req);
      const result = await handleScan(body);
      return sendJson(res, result.error ? 400 : 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/download') {
      const body = await readBody(req);
      if (!Array.isArray(body.items) || !body.items.length) {
        return sendJson(res, 400, { error: 'items is required' });
      }
      const job = makeJob();
      jobs.set(job.id, job);
      runJob(job, body).catch(err => {
        job.status = 'error';
        job.error = err && err.message ? err.message : String(err);
        job.finishedAt = nowISO();
      });
      return sendJson(res, 202, { jobId: job.id, job: publicJob(job) });
    }

    const jobMatch = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9]+)(\/stop)?$/);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) return sendJson(res, 404, { error: 'job not found' });
      if (req.method === 'GET' && !jobMatch[2]) return sendJson(res, 200, publicJob(job));
      if (req.method === 'POST' && jobMatch[2]) {
        job._stopped = true;
        job.message = 'stop requested';
        return sendJson(res, 200, publicJob(job));
      }
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    if (req.method === 'GET' && pathname === '/api/files') {
      const dir = url.searchParams.get('dir');
      const target = dir ? path.resolve(dir) : DOWNLOADS_ROOT;
      if (!target.startsWith(DOWNLOADS_ROOT) && target !== DOWNLOADS_ROOT) {
        return sendJson(res, 403, { error: 'path outside downloads root' });
      }
      const files = [];
      const walk = (d, depth) => {
        if (depth > 3) return;
        let entries = [];
        try {
          entries = fs.readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const abs = path.join(d, e.name);
          if (e.isDirectory()) {
            if (e.name === 'images' || e.name === 'main' || e.name === 'related' || depth === 0) walk(abs, depth + 1);
          } else if (/\.(jpe?g|png|webp|gif|avif|svg)$/i.test(e.name)) {
            try {
              const st = fs.statSync(abs);
              files.push({
                name: e.name,
                path: path.relative(DOWNLOADS_ROOT, abs),
                dir: path.relative(DOWNLOADS_ROOT, d),
                bytes: st.size,
                size: formatBytes(st.size),
              });
            } catch {
              /* ignore */
            }
          }
        }
      };
      walk(target, 0);
      files.sort((a, b) => b.bytes - a.bytes);
      return sendJson(res, 200, { root: DOWNLOADS_ROOT, dir: path.relative(DOWNLOADS_ROOT, target), count: files.length, files });
    }

    // Raw file serving for thumbnails / bulk save, restricted to downloads root.
    if (req.method === 'GET' && pathname.startsWith('/files/')) {
      const rel = decodeURIComponent(pathname.slice('/files/'.length));
      const abs = path.resolve(DOWNLOADS_ROOT, rel);
      if (!abs.startsWith(DOWNLOADS_ROOT + path.sep)) return sendText(res, 403, 'Forbidden');
      return serveStatic(res, abs);
    }

    return sendJson(res, 404, { error: 'not found', pathname });
  } catch (err) {
    return sendJson(res, 500, { error: err && err.message ? err.message : String(err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`pinterest-image-downloader web UI`);
  console.log(`  http://localhost:${PORT}`);
  console.log(`  downloads: ${DOWNLOADS_ROOT}`);
});

module.exports = { server };
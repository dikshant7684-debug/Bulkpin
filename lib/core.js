'use strict';

/**
 * Serverless core shared by the Vercel functions in /api.
 *
 * Vercel's runtime is stateless: no writable disk, no long-lived process,
 * and short per-invocation timeouts. So this module:
 *   - discovers images exactly like the CLI (src/pinterest.js + src/detect.js)
 *   - downloads them into MEMORY (no saveImage / no .index.json)
 *   - returns a ZIP buffer the caller streams back to the browser
 *
 * The original server.js (stateful, disk-backed, job-registry) is still used
 * for local `npm run web`; this file is the stateless counterpart.
 */

const { HttpClient, UA } = require('../src/http');
const { detect, modeLabel, normalizePinterestUrl, resolveShortLink } = require('../src/detect');
const { PinterestExtractor } = require('../src/pinterest');
const { Downloader } = require('../src/downloader');
const { formatBytes, nowISO } = require('../src/util');

const DEFAULTS = {
  maxPages: 40,
  maxScrolls: 25,
  timeout: 30000,
  retries: 3,
  concurrency: 8,
  minKb: 0,
  maxKb: 0,
  phash: true,
};

function clampNum(v, lo, hi, d) {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.max(lo, Math.min(hi, n));
}

function normalizeOpts(body = {}) {
  return {
    maxPages: clampNum(body.maxPages, 1, 200, DEFAULTS.maxPages),
    maxScrolls: clampNum(body.maxScrolls, 1, 200, DEFAULTS.maxScrolls),
    timeout: clampNum(body.timeout, 5000, 120000, DEFAULTS.timeout),
    retries: clampNum(body.retries, 0, 10, DEFAULTS.retries),
    concurrency: clampNum(body.concurrency, 1, 32, DEFAULTS.concurrency),
    minKb: Math.max(0, clampNum(body.minKb, 0, 1e6, DEFAULTS.minKb)),
    maxKb: Math.max(0, clampNum(body.maxKb, 0, 1e6, DEFAULTS.maxKb)),
    phash: body.phash !== false,
  };
}

function makeClient(opts) {
  return new HttpClient({ timeout: opts.timeout, retries: opts.retries, userAgent: UA.crawler });
}

function makeExtractor(client, opts) {
  return new PinterestExtractor(client, {
    maxPages: opts.maxPages,
    maxScrolls: opts.maxScrolls,
    timeout: opts.timeout,
  });
}

/**
 * Discover images for a URL without downloading. Mirrors server.js handleScan
 * but without the persistent dedup index (stateless).
 */
async function scan(rawUrl, body = {}) {
  const url = String(rawUrl || '').trim();
  if (!url) return { error: 'url is required' };
  const full = /^https?:\/\//i.test(url) ? url : 'https://' + url;
  const opts = normalizeOpts(body);

  const client = makeClient(opts);
  let info = detect(full);

  if (info.mode === 'short') {
    const resolved = await resolveShortLink(client, full);
    info = detect(resolved.url);
    if (!info.pinId) return { error: 'could not resolve short link', resolved: resolved.url };
  }

  const extractor = makeExtractor(client, opts);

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
      thumbnail: (pin.candidates && pin.candidates[0]) || pin.url || null,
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

  return {
    url: full,
    normalizedUrl: normalizePinterestUrl(full),
    mode: info.mode,
    modeLabel: modeLabel(info.mode),
    boardName,
    coverage,
    discovered: items.length,
    items: items.map((it, i) => ({ index: i, ...it })),
  };
}

/**
 * Download the given items into memory and return a ZIP buffer plus a summary.
 * @param {string} rawUrl
 * @param {Array} items
 * @param {object} body
 */
async function downloadToZip(rawUrl, items, body = {}) {
  const opts = normalizeOpts(body);
  const client = makeClient(opts);

  const downloader = new Downloader(client, {
    concurrency: opts.concurrency,
    minBytes: opts.minKb ? opts.minKb * 1024 : 0,
    maxBytes: opts.maxKb ? opts.maxKb * 1024 : 0,
    phashEnabled: opts.phash,
    userAgent: UA.desktop,
  });

  const { buildZip } = require('./zip');

  const entries = [];
  const seen = new Set();
  const failures = [];
  let duplicates = 0;
  let bytes = 0;

  await downloader.run(items, (item, result) => {
    if (!result.ok) {
      failures.push({ pinId: item.pinId, url: item.url, errors: result.errors });
      return;
    }

    // In-memory dedup by sha256 (stateless: no persistent index available).
    if (seen.has(result.hash)) {
      duplicates++;
      return;
    }
    seen.add(result.hash);

    const baseName = item.pinId ? String(item.pinId) : 'img_' + result.hash.substring(0, 12);
    const safe = baseName.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);
    entries.push({ name: `${safe}${result.ext}`, data: result.buffer });
    bytes += result.bytes;
  });

  const zip = buildZip(entries);

  return {
    zip,
    summary: {
      sourceUrl: rawUrl,
      normalizedUrl: normalizePinterestUrl(String(rawUrl || '')),
      requested: items.length,
      downloaded: entries.length,
      duplicatesSkipped: duplicates,
      failed: failures.length,
      failures,
      bytes,
      size: formatBytes(bytes),
      finishedAt: nowISO(),
    },
  };
}

module.exports = { scan, downloadToZip, normalizeOpts };
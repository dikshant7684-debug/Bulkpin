'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');

const { HttpClient, UA } = require('./http');
const { detect, modeLabel, normalizePinterestUrl, resolveShortLink, classifyPath } = require('./detect');
const { PinterestExtractor } = require('./pinterest');
const { Downloader, saveImage } = require('./downloader');
const { DedupIndex } = require('./dedup');
const { Progress } = require('./progress');
const { StopButton } = require('./stop');
const { writeMetadata, writeReport } = require('./metadata');
const { slugify, ensureDir, formatBytes, nowISO } = require('./util');

const DOWNLOADS_ROOT = path.join('Downloads', 'Pinterest');

/* ------------------------------------------------------------------ */
/* Argument parsing                                                    */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const opts = {
    mode: 'auto',
    concurrency: 8,
    maxPages: 40,
    maxScrolls: 25,
    timeout: 30000,
    retries: 3,
    cookies: null,
    phash: true,
    phashThreshold: 8,
    minKb: 0,
    maxKb: 0,
    outDir: null,
    allBoards: false,
    color: true,
    debug: false,
    yes: false,
    url: null,
    website: false,
  };
  const rest = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--mode': opts.mode = next(); break;
      case '--concurrency': opts.concurrency = parseInt(next(), 10); break;
      case '--max-pages': opts.maxPages = parseInt(next(), 10); break;
      case '--max-scrolls': opts.maxScrolls = parseInt(next(), 10); break;
      case '--timeout': opts.timeout = parseInt(next(), 10); break;
      case '--retries': opts.retries = parseInt(next(), 10); break;
      case '--cookies': opts.cookies = next(); break;
      case '--no-phash': opts.phash = false; break;
      case '--phash-threshold': opts.phashThreshold = parseInt(next(), 10); break;
      case '--min-kb': opts.minKb = parseFloat(next()); break;
      case '--max-kb': opts.maxKb = parseFloat(next()); break;
      case '--out-dir': opts.outDir = next(); break;
      case '--all-boards': opts.allBoards = true; break;
      case '--no-color': opts.color = false; break;
      case '--debug': opts.debug = true; break;
      case '-y':
      case '--yes': opts.yes = true; break;
      case '--website': opts.website = true; break;
      default:
        if (a.startsWith('--')) {
          // unknown flag -> ignore silently but record
          break;
        }
        rest.push(a);
    }
  }
  if (rest.length) opts.url = rest[0];
  return opts;
}

/* ------------------------------------------------------------------ */
/* Website (generic) mode — preserves the original behaviour           */
/* ------------------------------------------------------------------ */

function folderNameFromURL(urlStr) {
  try {
    const u = new URL(urlStr);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'pin' && parts[1]) return `pin-${parts[1]}`;
    const slug = parts.join('-') || u.hostname.split('.')[0];
    return (
      slug
        .replace(/[^a-zA-Z0-9-_]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 60) || 'images'
    );
  } catch {
    return 'images';
  }
}

async function runWebsiteMode(url, opts, stop) {
  const baseDir = 'images';
  const output = path.join(baseDir, folderNameFromURL(url));
  ensureDir(output);
  const cacheFile = path.join(baseDir, '.cache.json');

  let downloadedHashes = new Set();
  let downloadedURLs = new Set();
  try {
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    downloadedHashes = new Set(cache.hashes || []);
    downloadedURLs = new Set(cache.urls || []);
  } catch {
    /* first run */
  }

  let saveTimer = null;
  const saveCache = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fs.writeFileSync(cacheFile, JSON.stringify({ hashes: [...downloadedHashes], urls: [...downloadedURLs] }));
    }, 100);
  };

  const http = new HttpClient({ timeout: opts.timeout, retries: opts.retries, userAgent: UA.mobile });
  console.log('Fetching webpage...');
  const page = await http.request(url);
  if (page.status !== 200) {
    console.log('Website returned:', page.status);
    return 0;
  }
  const html = page.body.toString();
  const extracted = html.match(/https?:\/\/[^"'<>\\\s]+/gi) || [];
  const imageURLs = extracted
    .map(u => u.replace(/&/g, '&'))
    .filter(u => /\.(jpg|jpeg|png|webp|gif|avif)(\?|#|$)/i.test(u));
  const uniqueURLs = [...new Set(imageURLs)].filter(u => !downloadedURLs.has(u));

  console.log(
    `Found ${imageURLs.length} image URLs (${uniqueURLs.length} new, ${
      imageURLs.length - uniqueURLs.length
    } already in cache)`
  );
  if (!uniqueURLs.length) {
    console.log('Nothing new to download.');
    return 0;
  }

  const minBytes = opts.minKb ? opts.minKb * 1024 : 70 * 1024;
  const maxBytes = opts.maxKb ? opts.maxKb * 1024 : 200 * 1024;

  let downloaded = 0;
  let duplicates = 0;
  let skipped = 0;
  let index = 0;

  const worker = async () => {
    while (index < uniqueURLs.length) {
      if (stop && stop.stopped) {
        console.log('\nStopped. Partial results kept.');
        return;
      }
      const u = uniqueURLs[index++];
      try {
        downloadedURLs.add(u);
        const res = await http.request(u);
        if (res.status !== 200) continue;
        if (!res.contentType || !res.contentType.startsWith('image/')) continue;
        const buffer = res.body;
        if (!buffer.length) continue;
        const sizeKB = buffer.length / 1024;
        if (sizeKB < minBytes / 1024 || sizeKB > maxBytes / 1024) {
          skipped++;
          console.log(`Skipped (${sizeKB.toFixed(0)}KB):`, u);
          continue;
        }
        const hash = crypto.createHash('sha256').update(buffer).digest('hex');
        if (downloadedHashes.has(hash)) {
          duplicates++;
          console.log('Duplicate skipped:', u);
          continue;
        }
        downloadedHashes.add(hash);
        const ext = extensionFor(res.contentType, u);
        const filename = `${hash.substring(0, 16)}${ext}`;
        fs.writeFileSync(path.join(output, filename), buffer);
        saveCache();
        downloaded++;
        console.log(`[${downloaded}] Saved: ${filename}`);
      } catch (err) {
        console.log('Failed:', err.message);
      }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency }, worker));

  clearTimeout(saveTimer);
  fs.writeFileSync(cacheFile, JSON.stringify({ hashes: [...downloadedHashes], urls: [...downloadedURLs] }));

  console.log('\n========== RESULTS ==========');
  console.log('Downloaded:', downloaded);
  console.log('Duplicates skipped:', duplicates);
  console.log('Size-filtered (outside 70-200KB):', skipped);
  console.log('Cached total:', downloadedHashes.size, 'images');

  let totalBytes = 0;
  let totalFiles = 0;
  for (const file of fs.readdirSync(output)) {
    const stat = fs.statSync(path.join(output, file));
    if (stat.isFile() && file !== '.cache.json') {
      totalBytes += stat.size;
      totalFiles++;
    }
  }
  console.log(`Total in folder: ${totalFiles} images, ${(totalBytes / 1024 / 1024).toFixed(2)} MB`);
  console.log('Folder:', path.resolve(output));
  return downloaded;
}

function extensionFor(contentType, url) {
  const types = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/avif': '.avif',
    'image/svg+xml': '.svg',
  };
  try {
    return types[String(contentType || '').split(';')[0]] || path.extname(new URL(url).pathname) || '.jpg';
  } catch {
    return types[String(contentType || '').split(';')[0]] || '.jpg';
  }
}

/* ------------------------------------------------------------------ */
/* Pinterest mode                                                      */
/* ------------------------------------------------------------------ */

function outputDirFor(mode, info, opts) {
  if (opts.outDir) return opts.outDir;
  switch (mode) {
    case 'pin':
    case 'pin_related':
      return path.join(DOWNLOADS_ROOT, `pin_${info.pinId}`);
    case 'search':
      return path.join(DOWNLOADS_ROOT, slugify(info.query || 'search'));
    case 'board':
      return path.join(DOWNLOADS_ROOT, slugify(info.boardName || `${info.username}_${info.boardSlug}`));
    case 'profile':
      return path.join(DOWNLOADS_ROOT, slugify(info.username || 'profile'));
    default:
      return path.join(DOWNLOADS_ROOT, 'pinterest');
  }
}

async function runPinterest(url, opts, stop) {
  const ui = new Progress({ color: opts.color });
  const log = msg => {
    if (opts.debug) console.log('  [debug] ' + msg);
  };

  const http = new HttpClient({
    timeout: opts.timeout,
    retries: opts.retries,
    userAgent: UA.crawler,
    log,
  });

  if (opts.cookies) {
    try {
      http.importCookieFile(opts.cookies);
      ui.stage('Cookies imported', path.basename(opts.cookies));
    } catch (err) {
      ui.fail('Cookie import failed', err.message);
    }
  }

  let info = detect(url);
  if (info.mode === 'short') {
    ui.stage('Resolving short link');
    const resolved = await resolveShortLink(http, url);
    info = detect(resolved.url);
    if (!info.pinId) {
      ui.fail('Could not resolve short link', resolved.url);
      return { downloaded: 0, complete: false };
    }
  }

  if (info.mode === 'website') {
    ui.fail('Unsupported Pinterest URL', url);
    return { downloaded: 0, complete: false };
  }

  // Manual mode overrides
  let mode = info.mode;
  if (opts.mode && opts.mode !== 'auto') {
    const map = {
      pin: 'pin',
      main: 'pin',
      'pin-only': 'pin',
      'pin-related': 'pin_related',
      'pin+related': 'pin_related',
      related: 'pin_related',
      search: 'search',
      board: 'board',
      profile: 'profile',
    };
    mode = map[opts.mode] || mode;
  }
  if (mode === 'pin') mode = 'pin_related';

  const extractor = new PinterestExtractor(http, {
    maxPages: opts.maxPages,
    maxScrolls: opts.maxScrolls,
    timeout: opts.timeout,
    log,
  });
  if (stop) stop.on(() => extractor.stop());

  const outDir = outputDirFor(mode, info, opts);
  ensureDir(outDir);
  const indexFile = path.join(DOWNLOADS_ROOT, '.index.json');
  const index = new DedupIndex(indexFile, { phashEnabled: opts.phash, phashThreshold: opts.phashThreshold });

  const items = []; // {pinId, url, candidates, kind, boardName, title, description}
  let boardName = null;
  let coverage = {};
  let mainPins = 0;
  let relatedPins = 0;
  let pinsDiscovered = 0;

  const addItem = pin => {
    if (!pin || !pin.candidates || !pin.candidates.length) return false;
    items.push({
      pinId: pin.pinId || null,
      url: pin.url || null,
      normalizedUrl: pin.pinId ? `https://www.pinterest.com/pin/${pin.pinId}/` : pin.imageUrl,
      candidates: pin.candidates,
      kind: pin.kind || 'related',
      boardName: pin.boardName || boardName || null,
      username: pin.username || null,
      title: pin.title || '',
      description: pin.description || '',
      width: pin.width || null,
      height: pin.height || null,
      createdAt: pin.createdAt || null,
    });
    return true;
  };

  if (mode === 'pin_related') {
    ui.banner('Pinterest Image Extractor');
    ui.stage('Mode detected', 'Individual Pin');
    if (stop) ui.info('Press q (or Ctrl+C) to stop at any time.');
    const res = await extractor.extractPin(info.pinId, { includeRelated: true });
    coverage = res.coverage;
    if (res.main) {
      res.main.kind = 'main';
      addItem(res.main);
      mainPins = 1;
      ui.stage('Main pin found', res.main.imageUrl ? shorten(res.main.imageUrl) : 'no image URL');
    } else {
      ui.fail('Main pin image not found');
    }
    if (res.related.length) {
      ui.stage('Related section detected', `${res.related.length} related pins`);
      for (const r of res.related) addItem(r);
      relatedPins = res.related.length;
    } else {
      ui.warn('No related pins exposed by the public page');
    }
    if (!coverage.pinAvailable) {
      ui.fail('Pin is deleted, private or restricted');
    }
  } else if (mode === 'search') {    ui.banner('Pinterest Image Extractor');
    ui.stage('Mode detected', 'Pinterest Search');
    ui.stage('Query', info.query || '(empty)');
    if (stop) ui.info('Press q (or Ctrl+C) to stop at any time.');
    const res = await extractor.extractSearch(info.query, { scope: info.scope });
    coverage = res.coverage;
    for (const pin of res.pins) addItem(pin);
    pinsDiscovered = res.pins.length;
    ui.stage('Search results extracted', `${res.pins.length} pins`);
  } else if (mode === 'board') {
    ui.banner('Pinterest Image Extractor');
    ui.stage('Mode detected', 'Pinterest Board');
    if (stop) ui.info('Press q (or Ctrl+C) to stop at any time.');
    const res = await extractor.extractBoard(info.username, info.boardSlug);
    coverage = res.coverage;
    boardName = res.boardName;
    ui.stage('Board', res.boardName ? `${res.boardName}` : `${info.username}/${info.boardSlug}`);
    for (const pin of res.pins) addItem(pin);
    pinsDiscovered = res.pins.length;
    ui.stage('Pins extracted', `${res.pins.length} pins`);
  } else if (mode === 'profile') {
    ui.banner('Pinterest Image Extractor');
    ui.stage('Mode detected', 'Pinterest Profile');
    if (stop) ui.info('Press q (or Ctrl+C) to stop at any time.');
    const res = await extractor.extractProfile(info.username);
    coverage = res.coverage;
    ui.stage('Profile', res.username || info.username);
    for (const pin of res.pins) addItem(pin);
    pinsDiscovered = res.pins.length;
    ui.stage('Pins extracted', `${res.pins.length} pins`);
    if (opts.allBoards && res.boards.length) {
      ui.stage('Boards found', String(res.boards.length));
    }
  }

  pinsDiscovered = items.length;
  ui.stage('Total images queued', String(items.length));

  /* ---------- dedup pass (pre-download) ---------- */
  const toDownload = [];
  let duplicates = 0;
  const duplicateRecords = [];
  for (const item of items) {
    const dup = index.check({ pinId: item.pinId, url: item.normalizedUrl });
    if (dup) {
      duplicates++;
      duplicateRecords.push({ pinId: item.pinId, url: item.url, reason: dup.reason });
      continue;
    }
    toDownload.push(item);
  }
  if (duplicates) ui.stage('Duplicates skipped', `${duplicates} (cached)`);

  /* ---------- download pass ---------- */
  const downloader = new Downloader(http, {
    concurrency: opts.concurrency,
    minBytes: opts.minKb ? opts.minKb * 1024 : 0,
    maxBytes: opts.maxKb ? opts.maxKb * 1024 : 0,
    phashEnabled: opts.phash,
    userAgent: UA.desktop,
  });
  if (stop) stop.on(() => downloader.stop());

  const imagesDir = path.join(outDir, 'images');
  const mainDir = path.join(outDir, 'main');
  const relatedDir = path.join(outDir, 'related');
  ensureDir(imagesDir);

  const downloaded = [];
  const failures = [];
  let downloadedCount = 0;
  let failedCount = 0;
  let dupCount = 0;

  ui.setTotal(toDownload.length);
  const pushStats = () =>
    ui.setStats({
      pinsDiscovered,
      mainPins,
      relatedPins,
      downloaded: downloadedCount,
      duplicates: dupCount,
      failed: failedCount,
      hint: stop && stop.stopped ? 'STOPPED — press q to quit' : 'press q to stop',
    });
  pushStats();
  ui.setStatus('downloading');
  ui.render();
  const results = await downloader.run(toDownload, (item, result) => {
    if (!result.ok) {
      failedCount++;
      failures.push({ pinId: item.pinId, url: item.url, errors: result.errors });
      pushStats();
      ui.tick();
      return;
    }
    // post-download content dedup
    const dup = index.check({ pinId: item.pinId, url: item.normalizedUrl, hash: result.hash, phash: result.phash });
    if (dup) {
      dupCount++;
      duplicateRecords.push({ pinId: item.pinId, url: item.url, reason: dup.reason });
      failures.push({ pinId: item.pinId, url: item.url, skipped: true, reason: dup.reason });
      pushStats();
      ui.tick();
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

    // link into main/ or related/ without duplicating bytes
    const targetDir = item.kind === 'main' ? mainDir : relatedDir;
    if (item.kind === 'main' || item.kind === 'related') {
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

    downloadedCount++;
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
    pushStats();
    ui.tick();
  });

  ui.finishLine('');
  ui.stage('Images downloaded', String(downloadedCount));
  if (dupCount) ui.stage('Duplicates skipped', String(dupCount));
  if (failedCount) ui.stage('Failed downloads', String(failedCount));
  if (stop && stop.stopped) ui.stage('Stopped by user', 'partial results kept');

  index.save();

  /* ---------- metadata & report ---------- */
  const metaFile = writeMetadata(outDir, downloaded);
  // "complete" means the source was exhausted, not that every byte was fetched.
  const stopped = !!(stop && stop.stopped);
  let complete = false;
  if (mode === 'pin_related') {
    complete = !!(coverage.mainFound && coverage.relatedComplete !== false);
  } else if (mode === 'search' || mode === 'board' || mode === 'profile') {
    complete = coverage.complete === true || /exhausted|reported pin count|no new pins/.test(coverage.reason || '');
  }
  if (stopped) complete = false;
  const report = {
    sourceUrl: url,
    normalizedUrl: normalizePinterestUrl(url),
    mode,
    outputDir: path.resolve(outDir),
    pinsDiscovered,
    mainPins,
    relatedPins,
    uniqueImagesDownloaded: downloadedCount,
    duplicatesSkipped: duplicates + dupCount,
    failedDownloads: failedCount,
    coverage,
    complete,
    stoppedByUser: stopped,
    duplicateRecords,
    failures,
    requests: extractor.stats.requests,
    finishedAt: nowISO(),
  };
  const reportFile = writeReport(outDir, report);

  /* ---------- summary ---------- */
  let totalBytes = 0;
  for (const d of downloaded) totalBytes += d.bytes;

  console.log('\n========== RESULTS ==========');
  console.log('Mode:', modeLabel(mode === 'pin_related' ? 'pin_related' : mode));
  console.log('Pins discovered:', pinsDiscovered);
  console.log('Main pins:', mainPins);
  console.log('Related pins:', relatedPins);
  console.log('Unique images downloaded:', downloadedCount);
  console.log('Duplicates skipped:', duplicates + dupCount);
  console.log('Failed downloads:', failedCount);
  console.log('Total size:', formatBytes(totalBytes));
  if (coverage && coverage.reason) console.log('Pagination:', coverage.reason);
  if (stopped) {
    console.log('Status: STOPPED by user — partial results kept');
  } else if (!complete) {
    console.log('Status: INCOMPLETE — not every pin could be retrieved');
  } else {
    console.log('Status: complete');
  }
  console.log('Folder:', path.resolve(outDir));
  console.log('Metadata:', path.resolve(metaFile));
  console.log('Report:', path.resolve(reportFile));

  if (downloadedCount === 0) {
    console.log('\nNo files were downloaded.');
  }
  return { downloaded: downloadedCount, complete: report.complete };
}

function shorten(url) {
  if (!url) return '';
  return url.length > 64 ? url.slice(0, 61) + '...' : url;
}

/* ------------------------------------------------------------------ */
/* Entry                                                               */
/* ------------------------------------------------------------------ */

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function main(argv) {
  const opts = parseArgs(argv);

  let url = opts.url;
  if (!url) {
    const ui = new Progress({ color: opts.color });
    ui.banner('Pinterest Image Extractor');
    url = await prompt('Paste Pinterest URL: ');
    if (!url) {
      console.error('No URL provided.');
      process.exitCode = 1;
      return;
    }
  }
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

  const info = detect(url);
  const isPinterest = info.pinterest;

  // Stop button: press q (or s / Ctrl+C) to stop gracefully.
  const stop = new StopButton({
    onStop: () => {
      console.log('\nStopping… finishing current work.');
    },
  });
  stop.arm();

  try {
    if (!isPinterest || opts.website) {
      const downloaded = await runWebsiteMode(url, opts, stop);
      if (!downloaded) process.exitCode = 1;
      return;
    }

    const res = await runPinterest(url, opts, stop);
    if (!res.downloaded) process.exitCode = 1;
    else if (!res.complete) process.exitCode = 2;
  } finally {
    stop.disarm();
  }
}

module.exports = { main, parseArgs, runWebsiteMode, runPinterest };

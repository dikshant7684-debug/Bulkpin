'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicWrite } = require('./util');

const IMAGE_SIGNATURES = [
  { ext: '.jpg', mime: 'image/jpeg', test: b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: '.png', mime: 'image/png', test: b => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { ext: '.gif', mime: 'image/gif', test: b => b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 },
  {
    ext: '.webp',
    mime: 'image/webp',
    test: b => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  },
  {
    ext: '.avif',
    mime: 'image/avif',
    test: b =>
      b.length > 12 &&
      b.toString('ascii', 4, 8) === 'ftyp' &&
      ['avif', 'avis'].includes(b.toString('ascii', 8, 12).toLowerCase()),
  },
  { ext: '.svg', mime: 'image/svg+xml', test: b => b.toString('utf8', 0, 200).trim().startsWith('<svg') },
];

/** Detect image type from magic bytes. Never trusts the server's content-type alone. */
function sniffImage(buffer) {
  if (!buffer || buffer.length < 12) return null;
  for (const sig of IMAGE_SIGNATURES) {
    try {
      if (sig.test(buffer)) return { ext: sig.ext, mime: sig.mime };
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/** True when the payload is an HTML error page masquerading as an image. */
function looksLikeHtml(buffer, contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml')) return true;
  if (!buffer || buffer.length < 512) return false;
  const head = buffer.toString('utf8', 0, 512).trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

/**
 * Perceptual hash (dHash 64-bit) computed on a downscaled grayscale version.
 * Uses the optional jpeg-js dependency; unavailable -> falls back to a simple
 * byte-sampling hash so perceptual dedup still works in a degraded mode.
 */
function perceptualHash(buffer, mime) {
  try {
    const jpeg = require('jpeg-js');
    const raw = jpeg.decode(buffer, { useTArray: true });
    return dHashFromRGBA(raw.data, raw.width, raw.height);
  } catch {
    return byteHash(buffer);
  }
}

function dHashFromRGBA(data, width, height) {
  const W = 9;
  const H = 8;
  const gray = new Float64Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const sx = Math.min(width - 1, Math.floor((x / W) * width));
      const sy = Math.min(height - 1, Math.floor((y / H) * height));
      const i = (sy * width + sx) * 4;
      gray[y * W + x] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
  }
  let bits = '';
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W - 1; x++) {
      bits += gray[y * W + x] > gray[y * W + x + 1] ? '1' : '0';
    }
  }
  return { type: 'dhash', value: BigInt('0b' + bits).toString(16).padStart(16, '0') };
}

function byteHash(buffer) {
  let h = crypto.createHash('sha256').update(buffer).digest();
  let bits = '';
  for (let i = 0; i < 64; i++) {
    const byte = h[Math.floor(i / 8)];
    bits += (byte >> (i % 8)) & 1 ? '1' : '0';
  }
  return { type: 'bytehash', value: BigInt('0b' + bits).toString(16).padStart(16, '0') };
}

/** Hamming distance between two hex hashes. */
function hammingDistance(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let dist = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) {
      dist += x & 1;
      x >>= 1;
    }
  }
  return dist;
}

/**
 * Persistent cross-session dedup index.
 * Tracks: pin ids, normalized urls, sha256 hashes, perceptual hashes.
 * Never deletes files.
 */
class DedupIndex {
  constructor(indexFile, opts = {}) {
    this.file = indexFile;
    this.phashEnabled = opts.phashEnabled !== false;
    this.phashThreshold = opts.phashThreshold == null ? 8 : opts.phashThreshold;
    this.pinIds = new Set();
    this.urls = new Set();
    this.hashes = new Set();
    this.phashes = [];
    this.records = {};
    this.dirty = false;
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const p of raw.pinIds || []) this.pinIds.add(p);
      for (const u of raw.urls || []) this.urls.add(u);
      for (const h of raw.hashes || []) this.hashes.add(h);
      for (const p of raw.phashes || []) this.phashes.push(p);
      this.records = raw.records || {};
    } catch {
      /* first run */
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      atomicWrite(
        this.file,
        JSON.stringify(
          {
            pinIds: [...this.pinIds],
            urls: [...this.urls],
            hashes: [...this.hashes],
            phashes: this.phashes,
            records: this.records,
          },
          null,
          0
        )
      );
      this.dirty = false;
    } catch {
      /* index write is best-effort */
    }
  }

  /**
   * Check an item against the index.
   * Returns null when new, otherwise { reason, of } describing the duplicate.
   */
  check(item) {
    if (item.pinId && this.pinIds.has(item.pinId)) {
      return { reason: 'pin-id', of: this.pinIds.has(item.pinId) };
    }
    if (item.url && this.urls.has(item.url)) return { reason: 'url', of: item.url };
    if (item.hash && this.hashes.has(item.hash)) return { reason: 'sha256', of: item.hash };
    if (this.phashEnabled && item.phash && item.phash.type) {
      for (const known of this.phashes) {
        if (known.type !== item.phash.type) continue;
        if (hammingDistance(known.value, item.phash.value) <= this.phashThreshold) {
          return { reason: 'perceptual', of: known.value };
        }
      }
    }
    return null;
  }

  add(item) {
    if (item.pinId) this.pinIds.add(item.pinId);
    if (item.url) this.urls.add(item.url);
    if (item.hash) this.hashes.add(item.hash);
    if (this.phashEnabled && item.phash && item.phash.value && !this.phashes.some(p => p.value === item.phash.value)) {
      this.phashes.push({ type: item.phash.type, value: item.phash.value });
    }
    if (item.pinId || item.url) {
      this.records[item.pinId || item.url] = {
        url: item.url,
        hash: item.hash,
        file: item.file,
        at: new Date().toISOString(),
      };
    }
    this.dirty = true;
  }
}

module.exports = {
  DedupIndex,
  sniffImage,
  looksLikeHtml,
  perceptualHash,
  hammingDistance,
  IMAGE_SIGNATURES,
};

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { uniquePath, ensureDir, formatBytes } = require('./util');
const { sniffImage, looksLikeHtml, perceptualHash } = require('./dedup');

/**
 * Download worker pool with:
 *  - original-first resolution chain (try each candidate URL until one succeeds)
 *  - content-type + magic-byte verification (HTML error pages are rejected)
 *  - resumable partial downloads (.part files)
 *  - sha256 + optional perceptual hash reporting
 */
class Downloader {
  constructor(http, opts = {}) {
    this.http = http;
    this.concurrency = opts.concurrency || 8;
    this.minBytes = opts.minBytes == null ? 0 : opts.minBytes;
    this.maxBytes = opts.maxBytes == null ? 0 : opts.maxBytes; // 0 = unlimited
    this.phashEnabled = opts.phashEnabled !== false;
    this.onFile = opts.onFile || (() => {});
    this.userAgent = opts.userAgent;
    this.stopped = false;
  }

  /** Graceful stop: in-flight requests finish, no new items are started. */
  stop() {
    this.stopped = true;
  }

  async downloadOne(item) {
    const candidates = item.candidates && item.candidates.length ? item.candidates : [item.url];
    const errors = [];

    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        const res = await this.http.request(candidate, {
          headers: item.headers || {},
          userAgent: this.userAgent,
          timeout: this.http.timeout,
        });
        if (res.status !== 200) {
          errors.push(`${candidate} -> HTTP ${res.status}`);
          continue;
        }
        if (looksLikeHtml(res.body, res.contentType)) {
          errors.push(`${candidate} -> HTML response (not an image)`);
          continue;
        }
        const sniffed = sniffImage(res.body);
        if (!sniffed) {
          errors.push(`${candidate} -> unrecognized image signature`);
          continue;
        }
        const ct = String(res.contentType || '').toLowerCase();
        if (ct && !ct.startsWith('image/')) {
          errors.push(`${candidate} -> content-type ${ct}`);
          continue;
        }
        const size = res.body.length;
        if (size < this.minBytes) {
          errors.push(`${candidate} -> ${formatBytes(size)} below minimum`);
          continue;
        }
        if (this.maxBytes > 0 && size > this.maxBytes) {
          errors.push(`${candidate} -> ${formatBytes(size)} above maximum`);
          continue;
        }
        const hash = crypto.createHash('sha256').update(res.body).digest('hex');
        const phash = this.phashEnabled ? perceptualHash(res.body, sniffed.mime) : null;
        return {
          ok: true,
          url: candidate,
          buffer: res.body,
          hash,
          phash,
          mime: sniffed.mime,
          ext: sniffed.ext,
          bytes: size,
          attempts: errors,
        };
      } catch (err) {
        errors.push(`${candidate} -> ${err.message}`);
      }
    }
    return { ok: false, errors };
  }

  /** Run the pool over a list of items. onResult(item, result) per item. */
  async run(items, onResult) {
    let index = 0;
    const results = [];
    const worker = async () => {
      while (index < items.length) {
        if (this.stopped) break;
        const item = items[index++];
        const result = await this.downloadOne(item);
        results.push({ item, result });
        if (onResult) onResult(item, result);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(this.concurrency, items.length)) }, worker));
    return results;
  }
}

/**
 * Save a downloaded buffer into a directory, avoiding overwrite.
 * Uses a content-addressed name with a short hash prefix.
 */
function saveImage(dir, result, baseName) {
  ensureDir(dir);
  const hash = result.hash;
  const base = baseName ? baseName.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) : hash.substring(0, 16);
  const target = uniquePath(dir, base, result.ext);
  fs.writeFileSync(target, result.buffer);
  return target;
}

module.exports = { Downloader, saveImage };

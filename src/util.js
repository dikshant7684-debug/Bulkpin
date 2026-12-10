'use strict';

const fs = require('fs');
const path = require('path');

function slugify(input, { max = 60, lower = true } = {}) {
  let s = String(input == null ? '' : input)
    .replace(/&/g, ' and ')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '');
  if (lower) s = s.toLowerCase();
  return s.slice(0, max) || 'untitled';
}

function sanitizeId(id) {
  return String(id == null ? '' : id).replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 80) || 'pin';
}

function sleep(ms) {
  return new Promise(res => setTimeout(res, ms));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function atomicWrite(file, data) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function formatBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function uniquePath(dir, base, ext) {
  let candidate = path.join(dir, base + ext);
  if (!fs.existsSync(candidate)) return candidate;
  for (let i = 1; i < 1000; i++) {
    candidate = path.join(dir, `${base}-${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

function linkOrCopy(src, dest) {
  try {
    fs.linkSync(src, dest);
    return 'link';
  } catch {
    fs.copyFileSync(src, dest);
    return 'copy';
  }
}

function sha256(buffer) {
  return require('crypto').createHash('sha256').update(buffer).digest('hex');
}

function nowISO() {
  return new Date().toISOString();
}

module.exports = {
  slugify,
  sanitizeId,
  sleep,
  ensureDir,
  atomicWrite,
  formatBytes,
  uniquePath,
  linkOrCopy,
  sha256,
  nowISO,
};

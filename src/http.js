'use strict';

const https = require('https');
const http = require('http');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const UA = {
  crawler: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  desktop:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  mobile:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
};

function decompress(buf, encoding) {
  if (!buf || !buf.length) return buf;
  const enc = String(encoding || '').toLowerCase();
  try {
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('deflate')) {
      try {
        return zlib.inflateSync(buf);
      } catch {
        return zlib.inflateRawSync(buf);
      }
    }
  } catch {
    return buf;
  }
  return buf;
}

function parseCookieHeader(header) {
  const out = [];
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    out.push([part.slice(0, idx).trim(), part.slice(idx + 1).trim()]);
  }
  return out;
}

function cookieDomainMatches(cookieDomain, host) {
  if (!cookieDomain) return true;
  const cd = cookieDomain.replace(/^\./, '').toLowerCase();
  const h = String(host || '').toLowerCase();
  return h === cd || h.endsWith('.' + cd);
}

/**
 * HTTP client with a cookie jar, transparent decompression, redirect handling,
 * timeouts and retry with exponential backoff + jitter.
 */
class HttpClient {
  constructor(opts = {}) {
    this.timeout = opts.timeout || 30000;
    this.retries = opts.retries == null ? 3 : opts.retries;
    this.userAgent = opts.userAgent || UA.desktop;
    this.cookies = new Map(); // name -> {value, domain, path}
    this.verbose = !!opts.verbose;
    this.requestCount = 0;
    this.log = opts.log || (() => {});
  }

  /* ---------- cookie jar ---------- */

  setCookie(name, value, domain = '', cookiePath = '/') {
    this.cookies.set(name, { value, domain, path: cookiePath });
  }

  storeSetCookies(res, url) {
    const raw = res.headers['set-cookie'];
    if (!raw) return;
    const list = Array.isArray(raw) ? raw : [raw];
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      host = '';
    }
    for (const line of list) {
      const parts = String(line).split(';');
      const nv = parseCookieHeader(parts[0]);
      if (!nv.length) continue;
      const [name, value] = nv[0];
      let domain = '';
      let cookiePath = '/';
      let expired = false;
      for (const attr of parts.slice(1)) {
        const [k, v] = String(attr).split('=');
        const key = String(k || '').trim().toLowerCase();
        if (key === 'domain') domain = String(v || '').trim();
        else if (key === 'path') cookiePath = String(v || '').trim() || '/';
        else if (key === 'max-age' && Number(v) <= 0) expired = true;
      }
      if (expired) {
        this.cookies.delete(name);
        continue;
      }
      this.cookies.set(name, { value, domain, path: cookiePath });
    }
  }

  cookieHeader(url) {
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      return '';
    }
    const parts = [];
    for (const [name, c] of this.cookies) {
      if (!cookieDomainMatches(c.domain, host)) continue;
      parts.push(`${name}=${c.value}`);
    }
    return parts.join('; ');
  }

  /**
   * Import cookies from a file. Accepts Netscape cookies.txt or a JSON array
   * of {name, value, domain}. Cookie values are never logged or echoed.
   */
  importCookieFile(file) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(`Cannot read cookie file: ${err.message}`);
    }
    let count = 0;
    const trimmed = raw.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      let data;
      try {
        data = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`Cookie file is not valid JSON: ${err.message}`);
      }
      const list = Array.isArray(data) ? data : data.cookies || data.list || [];
      for (const c of list) {
        if (!c || !c.name) continue;
        this.setCookie(String(c.name), String(c.value == null ? '' : c.value), c.domain || '', c.path || '/');
        count++;
      }
    } else {
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const cols = t.split('\t');
        if (cols.length < 7) continue;
        const [, , , , , name, value] = cols;
        if (!name) continue;
        this.setCookie(name, value, cols[0], cols[2] || '/');
        count++;
      }
    }
    this.log(`Imported ${count} cookie(s) from ${path.basename(file)} (values not shown)`);
    return count;
  }

  /* ---------- requests ---------- */

  async request(url, opts = {}) {
    const maxRedirects = opts.maxRedirects == null ? 6 : opts.maxRedirects;
    const timeout = opts.timeout || this.timeout;
    const retries = opts.retries == null ? this.retries : opts.retries;
    let attempt = 0;
    let lastErr = null;

    while (attempt <= retries) {
      try {
        return await this._requestOnce(url, opts, timeout, maxRedirects);
      } catch (err) {
        lastErr = err;
        const retryable = err.retryable !== false;
        if (!retryable || attempt === retries) break;
        const wait = err.retryAfter || Math.min(15000, 500 * Math.pow(2, attempt)) + Math.floor(Math.random() * 400);
        this.log(`Retry ${attempt + 1}/${retries} in ${wait}ms (${err.message})`);
        await new Promise(r => setTimeout(r, wait));
        attempt++;
      }
    }
    throw lastErr || new Error(`Request failed: ${url}`);
  }

  _requestOnce(url, opts, timeout, redirectsLeft) {
    return new Promise((resolve, reject) => {
      let target;
      try {
        target = new URL(url);
      } catch {
        reject(new Error(`Invalid URL: ${url}`));
        return;
      }
      const client = target.protocol === 'http:' ? http : https;
      const headers = Object.assign(
        {
          'User-Agent': opts.userAgent || this.userAgent,
          Accept: opts.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'gzip, deflate, br',
        },
        opts.headers || {}
      );
      const cookie = this.cookieHeader(target.href);
      if (cookie && !headers.Cookie && !headers.cookie) headers.Cookie = cookie;

      const req = client.request(
        target,
        {
          method: opts.method || 'GET',
          headers,
        },
        res => {
          this.requestCount++;
          this.storeSetCookies(res, target.href);

          const status = res.statusCode;
          const loc = res.headers.location;
          if (status >= 300 && status < 400 && loc) {
            res.resume();
            if (redirectsLeft <= 0) {
              reject(Object.assign(new Error('Too many redirects'), { retryable: false }));
              return;
            }
            const next = new URL(loc, target.href).href;
            this._requestOnce(next, opts, timeout, redirectsLeft - 1).then(resolve, reject);
            return;
          }

          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('error', err => reject(err));
          res.on('end', () => {
            const raw = Buffer.concat(chunks);
            const body = decompress(raw, res.headers['content-encoding']);
            const result = {
              status,
              headers: res.headers,
              body,
              url: target.href,
              contentType: res.headers['content-type'] || '',
            };
            if (status === 429 || (status >= 500 && status < 600)) {
              const ra = Number(res.headers['retry-after']);
              const err = Object.assign(new Error(`HTTP ${status} from ${target.href}`), {
                retryable: true,
                status,
              });
              if (Number.isFinite(ra) && ra > 0) err.retryAfter = ra * 1000;
              reject(err);
              return;
            }
            resolve(result);
          });
        }
      );

      req.setTimeout(timeout, () => {
        req.destroy(Object.assign(new Error(`Timeout after ${timeout}ms: ${target.href}`), { retryable: true }));
      });
      req.on('error', err => {
        if (!err.retryable && err.code !== 'ECONNRESET' && err.code !== 'ETIMEDOUT') {
          err.retryable = true;
        }
        reject(err);
      });
      if (opts.body) req.write(opts.body);
      req.end();
    });
  }

  async getText(url, opts = {}) {
    const res = await this.request(url, opts);
    return { status: res.status, headers: res.headers, text: res.body.toString('utf8'), url: res.url };
  }

  async getJSON(url, opts = {}) {
    const res = await this.request(url, opts);
    let json = null;
    try {
      json = JSON.parse(res.body.toString('utf8'));
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, json, body: res.body, url: res.url };
  }

  /**
   * Pinterest resource API call. The endpoint names and payload shapes come
   * from Pinterest's own public web client behaviour.
   */
  async pinterestResource(sourceUrl, handler, endpoint, payload, opts = {}) {
    const data = encodeURIComponent(JSON.stringify(payload));
    const src = encodeURIComponent(sourceUrl);
    const url = `https://www.pinterest.com/resource/${endpoint}/get/?source_url=${src}&data=${data}`;
    const headers = {
      Accept: 'application/json, text/javascript, */*, q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
      'X-Pinterest-AppState': 'active',
      'X-Pinterest-PWS-Handler': handler,
      'X-Pinterest-Source-Url': sourceUrl,
      'X-CSRFToken': this.cookies.get('csrftoken') ? this.cookies.get('csrftoken').value : '',
      Referer: sourceUrl,
      Origin: 'https://www.pinterest.com',
    };
    const res = await this.getJSON(url, { headers, userAgent: opts.userAgent || UA.desktop });
    return { status: res.status, json: res.json, url: res.url };
  }
}

/** Pinterest's client sends the page handler as www<path>.js */
function pinterestHandler(pathname) {
  let p = String(pathname || '/');
  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/+$/, '');
  return 'www' + p + '.js';
}

module.exports = { HttpClient, UA, decompress, pinterestHandler };

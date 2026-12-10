'use strict';

const { UA } = require('./http');

const PINIMG_SIZE_SEGMENTS = new Set([
  'originals', '236x', '474x', '564x', '600x315', '736x', '170x', '136x136', '60x60',
  '120x120', '240x', '240x240', '345x', '480x', '600x', '720x', '1080x', '1200x',
  '736x-webp', '474x-webp', '236x-webp', '564x-webp', 'originals-webp',
]);

const PIN_HOST = 'www.pinterest.com';

/* ------------------------------------------------------------------ */
/* HTML / SSR parsing                                                  */
/* ------------------------------------------------------------------ */

function getScript(html, id) {
  const re = new RegExp(
    '<script[^>]*id=["\']' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '["\'][^>]*>([\\s\\S]*?)</script>',
    'i'
  );
  const m = html.match(re);
  return m ? m[1] : null;
}

/** Parse Pinterest's __PWS_INITIAL_PROPS__ SSR blob. */
function parseInitialProps(html) {
  const raw = getScript(html, '__PWS_INITIAL_PROPS__');
  if (!raw) return null;
  let text = raw.trim();
  // Some responses wrap the JSON in escaped quotes.
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      text = JSON.parse(text);
    } catch {
      /* keep raw */
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(text.replace(/\\u003C/g, '<').replace(/\\u003E/g, '>').replace(/\\u002F/g, '/'));
    } catch {
      return null;
    }
  }
}

function getReduxState(props) {
  if (!props) return null;
  const st = props.initialReduxState || props.__INITIAL_REDUX_STATE__ || props;
  return st && typeof st === 'object' ? st : null;
}

/**
 * Walk an arbitrary JSON tree collecting pin-like objects.
 * A pin has a string id plus at least one recognizable image/metadata field.
 */
function walkPins(node, out = new Map(), seen = new Set(), depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return out;
  if (seen.has(node)) return out;
  seen.add(node);

  if (Array.isArray(node)) {
    for (const item of node) walkPins(item, out, seen, depth + 1);
    return out;
  }

  const id = node.id || node.pin_id || node.entity_id;
  const isPinLike =
    typeof id === 'string' &&
    (node.images || node.image_large || node.image_medium || node.grid_title !== undefined ||
      node.dominant_color !== undefined || node.pinner !== undefined || node.board !== undefined);
  if (isPinLike && !out.has(id)) out.set(id, node);

  for (const key of Object.keys(node)) {
    const value = node[key];
    if (value && typeof value === 'object') walkPins(value, out, seen, depth + 1);
  }
  return out;
}

/** Extract pin-like objects from an SSR redux state. */
function pinsFromRedux(st) {
  if (!st) return new Map();
  const found = new Map();
  if (st.pins && typeof st.pins === 'object') {
    for (const [id, pin] of Object.entries(st.pins)) {
      if (pin && typeof pin === 'object') {
        const p = Object.assign({}, pin);
        if (!p.id) p.id = id;
        found.set(String(id), p);
      }
    }
  }
  // also sweep for anything else that looks like a pin (feeds, search, modules)
  for (const [id, pin] of walkPins(st)) {
    if (!found.has(id)) found.set(id, pin);
  }
  return found;
}

function boardFromRedux(st) {
  if (!st || !st.boards) return null;
  const boards = st.boards;
  if (Array.isArray(boards)) return boards[0] || null;
  const first = Object.values(boards)[0];
  return first && typeof first === 'object' ? first : null;
}

function usernameFromRedux(st) {
  if (!st || !st.users) return null;
  const users = st.users;
  if (Array.isArray(users)) return users[0] || null;
  const first = Object.values(users)[0];
  return first && typeof first === 'object' ? first : null;
}

/* ------------------------------------------------------------------ */
/* Image URL helpers                                                   */
/* ------------------------------------------------------------------ */

/** Rewrite a Pinterest CDN size segment to `originals` for max resolution. */
function upgradePinimg(url) {
  if (!url || typeof url !== 'string') return null;
  if (!/i\.pinimg\.com\//i.test(url)) return url;
  const m = url.match(/^(https?:\/\/i\.pinimg\.com\/)([^/?#]+)(\/.*)$/i);
  if (!m) return url;
  const [, prefix, size, rest] = m;
  if (!PINIMG_SIZE_SEGMENTS.has(size) && !/^\d+x\d*$/.test(size)) return url;
  if (size === 'originals') return url;
  return prefix + 'originals' + rest;
}

/** Pick the largest candidate from a srcset attribute. */
function pickLargestFromSrcset(srcset) {
  if (!srcset) return null;
  let best = null;
  let bestW = -1;
  for (const part of String(srcset).split(',')) {
    const bits = part.trim().split(/\s+/);
    if (!bits[0]) continue;
    const url = bits[0];
    const desc = bits[1] || '';
    let w = -1;
    const dm = desc.match(/(\d+(?:\.\d+)?)w/);
    if (dm) w = parseFloat(dm[1]);
    else {
      const xm = desc.match(/(\d+(?:\.\d+)?)x/);
      if (xm) w = parseFloat(xm[1]) * 1000;
    }
    if (w > bestW) {
      bestW = w;
      best = url;
    }
  }
  return best;
}

/** Pull every image URL out of raw HTML markup with attribute awareness. */
function imageUrlsFromHtml(html) {
  const out = new Map(); // url -> {width}
  const attrRe = /(src|srcset|data-src|data-lazy-src|data-original|data-image-src)\s*=\s*("([^"]*)"|'([^']*)')/gi;
  let m;
  while ((m = attrRe.exec(html))) {
    const raw = (m[3] || m[4] || '').trim();
    if (!raw) continue;
    const attr = m[1].toLowerCase();
    if (attr === 'srcset') {
      const big = pickLargestFromSrcset(raw);
      if (big) out.set(big, { width: 0 });
      for (const part of raw.split(',')) {
        const u = part.trim().split(/\s+/)[0];
        if (u) out.set(u, { width: 0 });
      }
    } else {
      out.set(raw, { width: 0 });
    }
  }
  return [...out.keys()];
}

/** Collect pin links and the image URLs that appear after each, in document order. */
function scrapePinGrid(html) {
  const results = [];
  const tokenRe = /\/pin\/([A-Za-z0-9_-]{5,30})(?:\/|\b)|https?:\/\/i\.pinimg\.com\/[^\s"'<>\\)]+/g;
  let m;
  let current = null;
  while ((m = tokenRe.exec(html))) {
    if (m[1]) {
      current = { pinId: m[1], urls: [] };
      results.push(current);
    } else if (current) {
      current.urls.push(m[0]);
    }
  }
  return results;
}

/* ------------------------------------------------------------------ */
/* Pin normalization                                                   */
/* ------------------------------------------------------------------ */

/** Normalize Pinterest's several image map shapes into one structure. */
function normalizeImages(raw) {
  const images = {};
  if (!raw) return images;
  if (typeof raw === 'string') {
    images.orig = { url: raw };
    return images;
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry) continue;
      const url = entry.url || entry.src;
      if (!url) continue;
      const key = entry.width && entry.height ? `${entry.width}x${entry.height}` : 'orig';
      images[key] = { url, width: entry.width, height: entry.height };
    }
    return images;
  }
  if (typeof raw !== 'object') return images;

  // legacy flat shape: { orig: {...}, "736x": {...} }
  const isFlat =
    Object.values(raw).every(v => !v || typeof v !== 'object' || !v.url) &&
    Object.values(raw).some(v => v && typeof v === 'object' && v.url);
  if (isFlat) {
    for (const [key, value] of Object.entries(raw)) {
      if (value && value.url) {
        images[key] = { url: value.url, width: value.width, height: value.height };
      }
    }
    return images;
  }

  // { orig: {url,width,height}, "736x": {url,width,height} }
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object') continue;
    if (value.url) {
      images[key] = { url: value.url, width: value.width, height: value.height };
    } else if (value.image_large || value.image_medium) {
      const url = value.image_large || value.image_medium;
      images[key] = { url, width: value.width, height: value.height };
    }
  }
  return images;
}

/** Turn a raw Pinterest pin object into the shape the downloader uses. */
function normalizePin(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.pin_id || raw.entity_id || '').trim();
  if (!id) return null;

  const images = normalizeImages(raw.images);
  if (!Object.keys(images).length) {
    if (raw.image_large) images.large = { url: raw.image_large, width: raw.image_large_width, height: raw.image_large_height };
    if (raw.image_medium) images.medium = { url: raw.image_medium };
    if (raw.image_grid) images.grid = { url: raw.image_grid };
  }

  // Ordered candidate chain: original first, then upgraded variants.
  const candidates = [];
  const pushCandidate = url => {
    if (!url || typeof url !== 'string') return;
    if (!/^https?:\/\//i.test(url)) return;
    if (!candidates.includes(url)) candidates.push(url);
    const up = upgradePinimg(url);
    if (up && !candidates.includes(up)) candidates.unshift(up);
  };

  if (images.orig && images.orig.url) pushCandidate(images.orig.url);
  const ordered = ['736x', '564x', '474x', '600x', 'large', 'orig', 'originals'];
  for (const key of ordered) {
    if (images[key] && images[key].url && !images.orig) pushCandidate(images[key].url);
  }
  for (const [key, value] of Object.entries(images)) {
    if (key === 'orig') continue;
    if (value && value.url) pushCandidate(value.url);
  }
  if (!candidates.length && raw.image_large) pushCandidate(raw.image_large);
  if (!candidates.length && raw.image_medium) pushCandidate(raw.image_medium);

  const best =
    images.orig ||
    Object.values(images).sort((a, b) => (b.width || 0) - (a.width || 0))[0] ||
    null;

  const board = raw.board && typeof raw.board === 'object' ? raw.board : null;
  const pinner = raw.pinner && typeof raw.pinner === 'object' ? raw.pinner : null;

  return {
    pinId: id,
    url: `https://${PIN_HOST}/pin/${id}/`,
    title: raw.grid_title || raw.title || raw.alt_text || (raw.description || '').slice(0, 120) || '',
    description: raw.description || raw.grid_title || '',
    link: raw.link || null,
    board: board
      ? {
          id: board.id ? String(board.id) : null,
          name: board.name || null,
          url: board.url ? new URL(board.url, 'https://www.pinterest.com').href : null,
        }
      : null,
    boardName: board && board.name ? board.name : null,
    username:
      (pinner && (pinner.username || pinner.alias)) ||
      raw.username ||
      (raw.native_creator && raw.native_creator.username) ||
      null,
    createdAt: raw.created_at || raw.created_time || null,
    dominantColor: raw.dominant_color || null,
    width: best ? best.width || null : raw.image_large_width || null,
    height: best ? best.height || null : raw.image_large_height || null,
    isVideo: !!raw.is_video,
    images,
    candidates,
    imageUrl: candidates[0] || null,
    raw,
  };
}

/* ------------------------------------------------------------------ */
/* Extractor                                                           */
/* ------------------------------------------------------------------ */

class PinterestExtractor {
  constructor(http, opts = {}) {
    this.http = http;
    this.opts = opts;
    this.maxPages = opts.maxPages || 40;
    this.maxScrolls = opts.maxScrolls || 25;
    this.timeout = opts.timeout || 30000;
    this.crawler = opts.userAgent || UA.crawler;
    this.desktop = UA.desktop;
    this.log = opts.log || (() => {});
    this.onStage = opts.onStage || (() => {});
    this.stopped = false;
    this.stats = { requests: 0 };
  }

  stop() {
    this.stopped = true;
  }

  _get(url, opts = {}) {
    return this.http.getText(url, {
      userAgent: this.crawler,
      timeout: this.timeout,
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      ...opts,
    });
  }

  /** Prime the session cookie jar so subsequent API calls work. */
  async primeSession() {
    try {
      await this.http.getText(`https://${PIN_HOST}/`, {
        userAgent: this.desktop,
        timeout: this.timeout,
      });
    } catch {
      /* session priming is best-effort */
    }
  }

  /* ---------------------- pin ---------------------- */

  /**
   * Extract a single pin plus its related/recommended pins.
   * Sources: PinResource API, SSR redux state, and the pin page markup.
   */
  async extractPin(pinId, opts = {}) {
    const includeRelated = opts.includeRelated !== false;
    const pinUrl = `https://${PIN_HOST}/pin/${pinId}/`;
    const result = { pinId, pinUrl, main: null, related: [], coverage: {}, sources: [], errors: [] };

    // 1. PinResource API (authoritative for the main pin)
    let apiPin = null;
    try {
      const res = await this.http.pinterestResource(pinUrl, 'www/pin/[id].js', 'PinResource', {
        options: { id: pinId },
        context: {},
      });
      this.stats.requests++;
      if (res.status === 200 && res.json) {
        const data = res.json && res.json.resource_response && res.json.resource_response.data;
        if (data) {
          apiPin = Array.isArray(data) ? data[0] : data;
          result.sources.push('PinResource');
        }
      } else if (res.status === 404 || res.status === 410) {
        result.errors.push(`PinResource HTTP ${res.status}`);
      }
    } catch (err) {
      result.errors.push('PinResource: ' + err.message);
    }

    // 2. Pin page HTML + SSR
    let html = '';
    let ssrPins = new Map();
    try {
      const page = await this._get(pinUrl);
      this.stats.requests++;
      html = page.text || '';
      if (page.status !== 200) result.errors.push(`Pin page HTTP ${page.status}`);
      const props = parseInitialProps(html);
      const st = getReduxState(props);
      if (st) {
        ssrPins = pinsFromRedux(st);
        if (ssrPins.size) result.sources.push('SSR');
      }
    } catch (err) {
      result.errors.push('Pin page: ' + err.message);
    }

    // 3. Deleted / restricted detection via oEmbed
    try {
      const oembed = await this.http.getJSON(
        `https://${PIN_HOST}/oembed.json?url=${encodeURIComponent(pinUrl)}`,
        { userAgent: this.desktop, timeout: this.timeout }
      );
      this.stats.requests++;
      if (oembed.status === 200 && oembed.json) {
        result.coverage.pinAvailable = true;
        if (oembed.json.html) {
          const og = oembed.json.html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
          if (og && !apiPin) {
            apiPin = { id: pinId, images: { orig: { url: og[1] } } };
          }
        }
      } else if (oembed.status === 400 || oembed.status === 404) {
        result.coverage.pinAvailable = false;
        result.coverage.pinStatus = 'deleted_or_private';
        result.errors.push('oEmbed reports the pin is deleted, private or restricted');
      }
    } catch (err) {
      result.errors.push('oEmbed: ' + err.message);
    }

    // Main pin: prefer the API object, fall back to SSR / HTML.
    const candidates = [];
    if (apiPin) candidates.push(normalizePin(apiPin));
    for (const [id, raw] of ssrPins) {
      if (id === pinId) candidates.push(normalizePin(raw));
    }
    const main = candidates.find(p => p && p.candidates.length) || candidates.find(Boolean) || null;
    if (main) {
      result.main = main;
    } else {
      // Last resort: pull the largest image directly out of the page markup.
      const urls = imageUrlsFromHtml(html);
      if (urls.length) {
        result.main = {
          pinId,
          url: pinUrl,
          title: '',
          description: '',
          candidates: urls.map(u => upgradePinimg(u)).filter(Boolean),
          imageUrl: urls[0],
          images: {},
          source: 'html',
        };
        result.sources.push('HTML');
      }
    }
    if (main && main.source !== 'html') result.sources.push('pin-object');

    // Related pins
    if (includeRelated) {
      const relatedMap = new Map();

      const absorb = raw => {
        const norm = normalizePin(raw);
        if (!norm || !norm.candidates.length) return;
        if (norm.pinId === pinId) return;
        if (!relatedMap.has(norm.pinId)) relatedMap.set(norm.pinId, norm);
      };

      // a) related pins embedded in the PinResource payload
      if (apiPin) {
        for (const raw of walkPins(apiPin).values()) absorb(raw);
      }
      // b) related pins present in the SSR redux state
      for (const [id, raw] of ssrPins) {
        if (id !== pinId) absorb(raw);
      }
      // c) the dedicated related-pin feed (paginated)
      const feed = await this.extractRelatedPinFeed(pinId);
      if (feed.pins.length) {
        result.sources.push('RelatedPinFeedResource');
        for (const raw of feed.pins) absorb(raw);
        result.coverage.relatedPagesFetched = feed.pagesFetched;
        result.coverage.relatedComplete = feed.complete;
        result.coverage.relatedReason = feed.reason;
      }
      // d) related pins scraped from the rendered page markup
      if (html) {
        const grid = scrapePinGrid(html);
        for (const entry of grid) {
          if (entry.pinId === pinId) continue;
          const urls = entry.urls.map(u => upgradePinimg(u)).filter(Boolean);
          if (!urls.length) continue;
          if (!relatedMap.has(entry.pinId)) {
            relatedMap.set(entry.pinId, {
              pinId: entry.pinId,
              url: `https://${PIN_HOST}/pin/${entry.pinId}/`,
              title: '',
              description: '',
              candidates: urls,
              imageUrl: urls[0],
              images: {},
              source: 'html-grid',
            });
          }
        }
        // e) standalone images that belong to related cards
        if (!relatedMap.size) {
          const urls = imageUrlsFromHtml(html);
          for (const u of urls.slice(0, 200)) {
            const up = upgradePinimg(u);
            if (!up) continue;
            relatedMap.set('html-' + up, {
              pinId: null,
              url: up,
              title: '',
              description: '',
              candidates: [up],
              imageUrl: up,
              images: {},
              source: 'html-image',
            });
          }
        }
      }

      result.related = [...relatedMap.values()];
      result.coverage.relatedCount = result.related.length;
      if (result.coverage.relatedComplete == null) {
        result.coverage.relatedComplete = false;
        result.coverage.relatedReason =
          'related pins are only partially exposed by the public page; no infinite-scroll feed endpoint is available without an authenticated session';
      }
    } else {
      result.coverage.relatedComplete = true;
    }

    result.coverage.mainFound = !!result.main;
    return result;
  }

  /**
   * Fetch the related/recommended pins feed for a pin.
   * Endpoint: RelatedPinFeedResource (v3_related_pins_for_pin_seo).
   * Paginated with the `bookmarks` array.
   */
  async extractRelatedPinFeed(pinId) {
    const out = { pins: [], pagesFetched: 0, complete: false, reason: null };
    const pinUrl = `https://${PIN_HOST}/pin/${pinId}/`;
    const seen = new Set();
    let bookmark = null;
    let noNew = 0;

    for (let page = 0; page < this.maxPages; page++) {
      if (this.stopped) {
        out.reason = 'stopped by user';
        break;
      }
      const options = { gated: false, page_size: 25, pin: pinId };
      if (bookmark) options.bookmarks = [bookmark];
      let res;
      try {
        res = await this.http.pinterestResource(pinUrl, 'www/pin/[id].js', 'RelatedPinFeedResource', {
          options,
          context: {},
        });
        this.stats.requests++;
      } catch (err) {
        out.reason = 'RelatedPinFeedResource: ' + err.message;
        break;
      }
      if (res.status !== 200 || !res.json) {
        out.reason = `RelatedPinFeedResource HTTP ${res.status}`;
        break;
      }
      const rr = res.json.resource_response || {};
      const data = rr.data;
      const list = Array.isArray(data) ? data : data ? [data] : [];
      const before = seen.size;
      for (const raw of list) {
        const id = raw && raw.id ? String(raw.id) : null;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.pins.push(raw);
      }
      const added = seen.size - before;
      out.pagesFetched = page + 1;
      const next = rr.bookmark || res.json.bookmark || null;
      if (added === 0) noNew++;
      else noNew = 0;
      if (!next || next === bookmark || noNew >= 3) {
        out.reason = !next ? 'bookmark exhausted' : noNew >= 3 ? 'no new pins returned' : 'bookmark unchanged';
        out.complete = !!next === false || noNew >= 3;
        break;
      }
      bookmark = next;
    }
    if (!out.reason) out.reason = 'page limit reached';
    return out;
  }

  /* ---------------------- board ---------------------- */

  async extractBoard(username, boardSlug, opts = {}) {
    const boardUrl = `https://${PIN_HOST}/${username}/${boardSlug}/`;
    const out = {
      url: boardUrl,
      username,
      boardSlug,
      boardName: null,
      boardId: null,
      pinCount: null,
      pins: [],
      coverage: { pagesFetched: 0, complete: false, reason: null },
      errors: [],
      sources: [],
    };

    const pinMap = new Map();
    const absorb = raw => {
      const norm = normalizePin(raw);
      if (!norm) return;
      if (!norm.candidates.length) return;
      const prev = pinMap.get(norm.pinId);
      if (!prev || prev.candidates.length < norm.candidates.length) pinMap.set(norm.pinId, norm);
    };

    // 1. SSR board page
    let st = null;
    try {
      const page = await this._get(boardUrl);
      this.stats.requests++;
      if (page.status !== 200) out.errors.push(`Board page HTTP ${page.status}`);
      const props = parseInitialProps(page.text || '');
      st = getReduxState(props);
      if (st) {
        const board = boardFromRedux(st);
        if (board) {
          out.boardId = board.id ? String(board.id) : null;
          out.boardName = board.name || null;
          out.pinCount = board.pin_count || board.pinCount || null;
          if (board.url) out.boardUrl = new URL(board.url, 'https://www.pinterest.com').href;
        }
        for (const raw of pinsFromRedux(st).values()) absorb(raw);
        out.sources.push('SSR');
      }
    } catch (err) {
      out.errors.push('Board page: ' + err.message);
    }

    // Resolve the numeric board id when SSR didn't give one.
    if (!out.boardId) {
      const resolved = await this.resolveBoardId(username, boardSlug);
      if (resolved) {
        out.boardId = resolved.id;
        if (!out.boardName) out.boardName = resolved.name;
        if (!out.pinCount) out.pinCount = resolved.pin_count || null;
      }
    }

    // 2. BoardFeedResource pagination
    if (out.boardId) {
      let bookmark = null;
      let noNew = 0;
      for (let page = 0; page < this.maxPages; page++) {
        if (this.stopped) {
          out.coverage.reason = 'stopped by user';
          break;
        }
        const payload = {
          options: {
            board_id: out.boardId,
            board_url: out.boardUrl || boardUrl,
            field_set_key: 'react_grid_pin',
            page_size: 25,
          },
          context: {},
        };
        if (bookmark) payload.options.bookmarks = [bookmark];
        let res;
        try {
          res = await this.http.pinterestResource(boardUrl, 'www/[username]/[board].js', 'BoardFeedResource', payload);
          this.stats.requests++;
        } catch (err) {
          out.errors.push('BoardFeedResource: ' + err.message);
          break;
        }
        if (res.status !== 200 || !res.json) {
          out.errors.push(`BoardFeedResource HTTP ${res.status}`);
          break;
        }
        const rr = res.json.resource_response || {};
        const data = rr.data;
        const list = Array.isArray(data) ? data : data ? [data] : [];
        const before = pinMap.size;
        for (const raw of list) absorb(raw);
        const added = pinMap.size - before;
        out.coverage.pagesFetched = page + 1;
        const nextBookmark = rr.bookmark || (res.json.bookmark || null);
        if (added === 0) noNew++;
        else noNew = 0;
        if (!nextBookmark || nextBookmark === bookmark || noNew >= 3) {
          out.coverage.reason = noNew >= 3 ? 'no new pins returned' : 'bookmark exhausted';
          break;
        }
        bookmark = nextBookmark;
        if (out.pinCount && pinMap.size >= out.pinCount) {
          out.coverage.reason = 'reached reported pin count';
          break;
        }
      }
      if (!out.coverage.reason) out.coverage.reason = 'page limit reached';
    } else {
      out.errors.push('Could not resolve board id; pagination skipped');
    }

    // 3. Board RSS (extra pins; requires a primed session)
    if (opts.useRss !== false) {
      try {
        await this.primeSession();
        const rss = await this.http.getText(
          `https://${PIN_HOST}/${username}/${boardSlug}.rss`,
          { userAgent: this.desktop, timeout: this.timeout }
        );
        this.stats.requests++;
        if (rss.status === 200 && /<item>/i.test(rss.text)) {
          const urls = [...rss.text.matchAll(/https?:\/\/i\.pinimg\.com\/[^\s<>"']+/g)].map(m => m[0]);
          const ids = [...rss.text.matchAll(/\/pin\/([A-Za-z0-9_-]+)/g)].map(m => m[1]);
          for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            const candidates = [];
            for (const u of urls) {
              if (u.includes(id)) candidates.push(upgradePinimg(u));
            }
            if (!candidates.length) continue;
            if (!pinMap.has(id)) {
              pinMap.set(id, {
                pinId: id,
                url: `https://${PIN_HOST}/pin/${id}/`,
                title: '',
                description: '',
                candidates,
                imageUrl: candidates[0],
                images: {},
                source: 'rss',
              });
            }
          }
          out.sources.push('RSS');
        }
      } catch (err) {
        out.errors.push('RSS: ' + err.message);
      }
    }

    out.pins = [...pinMap.values()];
    if (out.pinCount && out.pins.length >= out.pinCount) {
      out.coverage.complete = true;
      out.coverage.reason = out.coverage.reason || 'all pins retrieved';
    }
    return out;
  }

  /** Look up a board's numeric id through the board's own page data. */
  async resolveBoardId(username, boardSlug) {
    try {
      const res = await this.http.pinterestResource(
        `https://${PIN_HOST}/${username}/${boardSlug}/`,
        'www/[username]/[board].js',
        'BoardResource',
        { options: { username, slug: boardSlug }, context: {} }
      );
      this.stats.requests++;
      if (res.status === 200 && res.json) {
        const data = res.json.resource_response && res.json.resource_response.data;
        const board = Array.isArray(data) ? data[0] : data;
        if (board && board.id) {
          return {
            id: String(board.id),
            name: board.name || null,
            pin_count: board.pin_count || null,
          };
        }
      }
    } catch {
      /* fall through to the scrape path */
    }
    try {
      const page = await this._get(`https://${PIN_HOST}/${username}/${boardSlug}/`);
      this.stats.requests++;
      const props = parseInitialProps(page.text || '');
      const st = getReduxState(props);
      const board = boardFromRedux(st);
      if (board && board.id) {
        return { id: String(board.id), name: board.name || null, pin_count: board.pin_count || null };
      }
    } catch {
      /* give up quietly */
    }
    return null;
  }

  /* ---------------------- profile ---------------------- */

  async extractProfile(username, opts = {}) {
    const profileUrl = `https://${PIN_HOST}/${username}/`;
    const out = {
      url: profileUrl,
      username,
      userId: null,
      boards: [],
      pins: [],
      coverage: { pagesFetched: 0, complete: false, reason: null },
      errors: [],
      sources: [],
    };

    const pinMap = new Map();
    const absorb = raw => {
      const norm = normalizePin(raw);
      if (norm && norm.candidates.length) pinMap.set(norm.pinId, norm);
    };

    let st = null;
    try {
      const page = await this._get(profileUrl);
      this.stats.requests++;
      const props = parseInitialProps(page.text || '');
      st = getReduxState(props);
      if (st) {
        const user = usernameFromRedux(st);
        if (user) {
          out.userId = user.id ? String(user.id) : null;
          if (user.username) out.username = user.username;
        }
        if (st.boards && typeof st.boards === 'object') {
          for (const board of Object.values(st.boards)) {
            if (!board || !board.id) continue;
            out.boards.push({
              id: String(board.id),
              name: board.name || null,
              url: board.url ? new URL(board.url, 'https://www.pinterest.com').href : null,
              pin_count: board.pin_count || null,
            });
          }
        }
        for (const raw of pinsFromRedux(st).values()) absorb(raw);
        out.sources.push('SSR');
      }
    } catch (err) {
      out.errors.push('Profile page: ' + err.message);
    }

    // UserPinsResource pagination (username based)
    let bookmark = null;
    let noNew = 0;
    for (let page = 0; page < this.maxPages; page++) {
      if (this.stopped) {
        out.coverage.reason = 'stopped by user';
        break;
      }
      const payload = {
        options: {
          username: out.username,
          field_set_key: 'profile_grid_item',
          page_size: 25,
        },
        context: {},
      };
      if (bookmark) payload.options.bookmarks = [bookmark];
      let res;
      try {
        res = await this.http.pinterestResource(profileUrl, 'www/[username].js', 'UserPinsResource', payload);
        this.stats.requests++;
      } catch (err) {
        out.errors.push('UserPinsResource: ' + err.message);
        break;
      }
      if (res.status !== 200 || !res.json) {
        out.errors.push(`UserPinsResource HTTP ${res.status}`);
        break;
      }
      const rr = res.json.resource_response || {};
      const data = rr.data;
      const list = Array.isArray(data) ? data : data ? [data] : [];
      const before = pinMap.size;
      for (const raw of list) absorb(raw);
      const added = pinMap.size - before;
      out.coverage.pagesFetched = page + 1;
      const nextBookmark = rr.bookmark || res.json.bookmark || null;
      if (added === 0) noNew++;
      else noNew = 0;
      if (!nextBookmark || nextBookmark === bookmark || noNew >= 3) {
        out.coverage.reason = noNew >= 3 ? 'no new pins returned' : 'bookmark exhausted';
        break;
      }
      bookmark = nextBookmark;
    }
    if (!out.coverage.reason) out.coverage.reason = 'page limit reached';

    out.pins = [...pinMap.values()];
    return out;
  }

  /* ---------------------- search ---------------------- */

  async extractSearch(query, opts = {}) {
    const scope = opts.scope === 'boards' ? 'boards' : 'pins';
    const searchUrl = `https://${PIN_HOST}/search/${scope}/?q=${encodeURIComponent(query)}`;
    const out = {
      url: searchUrl,
      query,
      scope,
      pins: [],
      coverage: { pagesFetched: 0, complete: false, reason: null },
      errors: [],
      sources: [],
    };

    const pinMap = new Map();
    const absorb = raw => {
      const norm = normalizePin(raw);
      if (norm && norm.candidates.length) pinMap.set(norm.pinId, norm);
    };

    // SSR (may be empty on current Pinterest builds)
    try {
      const page = await this._get(searchUrl);
      this.stats.requests++;
      const props = parseInitialProps(page.text || '');
      const st = getReduxState(props);
      if (st) {
        for (const raw of pinsFromRedux(st).values()) absorb(raw);
        if (pinMap.size) out.sources.push('SSR');
      }
    } catch (err) {
      out.errors.push('Search page: ' + err.message);
    }

    // SearchResource pagination
    let bookmark = null;
    let noNew = 0;
    for (let page = 0; page < this.maxPages; page++) {
      if (this.stopped) {
        out.coverage.reason = 'stopped by user';
        break;
      }
      const payload = {
        options: {
          query,
          scope: 'pins',
          page_size: 25,
        },
        context: {},
      };
      if (bookmark) payload.options.bookmarks = [bookmark];
      let res;
      try {
        res = await this.http.pinterestResource(searchUrl, 'www/search/[scope].js', 'SearchResource', payload);
        this.stats.requests++;
      } catch (err) {
        out.errors.push('SearchResource: ' + err.message);
        break;
      }
      if (res.status !== 200 || !res.json) {
        out.errors.push(`SearchResource HTTP ${res.status}`);
        break;
      }
      const rr = res.json.resource_response || {};
      const data = rr.data;
      const list = Array.isArray(data) ? data : data ? [data] : [];
      const before = pinMap.size;
      for (const raw of list) absorb(raw);
      const added = pinMap.size - before;
      out.coverage.pagesFetched = page + 1;
      const nextBookmark = rr.bookmark || res.json.bookmark || null;
      if (added === 0) noNew++;
      else noNew = 0;
      if (!nextBookmark || nextBookmark === bookmark || noNew >= 3) {
        out.coverage.reason = noNew >= 3 ? 'no new pins returned' : 'bookmark exhausted';
        break;
      }
      bookmark = nextBookmark;
    }
    if (!out.coverage.reason) out.coverage.reason = 'page limit reached';

    out.pins = [...pinMap.values()];
    return out;
  }
}

module.exports = {
  PinterestExtractor,
  parseInitialProps,
  getReduxState,
  pinsFromRedux,
  normalizePin,
  normalizeImages,
  upgradePinimg,
  pickLargestFromSrcset,
  imageUrlsFromHtml,
  scrapePinGrid,
  walkPins,
  getScript,
};

'use strict';

const PIN_HOSTS = new Set(['pinterest.com', 'www.pinterest.com', 'm.pinterest.com', 'pin.it', 'pinterest.ca', 'www.pinterest.ca', 'pinterest.co.uk', 'www.pinterest.co.uk', 'pinterest.fr', 'www.pinterest.fr', 'pinterest.de', 'www.pinterest.de', 'pinterest.com.au', 'www.pinterest.com.au', 'in.pinterest.com']);

const RESERVED = new Set([
  'search', 'pin', 'pin-send', 'pins', 'topics', 'ideas', 'settings', 'login', 'signup',
  'about', 'business', 'news-hub', 'today', 'categories', 'discover', 'resource',
  'oembed.json', 'boards', 'collections', 'following', 'invite', 'goodideas',
]);

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isPinterestHost(url) {
  const h = hostOf(url);
  if (PIN_HOSTS.has(h)) return true;
  return h.endsWith('.pinterest.com');
}

/** Pinterest path segment that identifies the kind of page. */
function classifyPath(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return { kind: 'unknown', segments: [] };
  }
  const segments = u.pathname.split('/').filter(Boolean);
  const host = u.hostname.toLowerCase();

  if (host === 'pin.it' || host.endsWith('.pin.it')) {
    return { kind: 'short', segments, pinId: null };
  }

  // /pin/<id>/... (may include /sent/, /comments/, /created/)
  if (segments[0] === 'pin' && segments[1]) {
    return { kind: 'pin', segments, pinId: segments[1] };
  }

  // /search/pins/?q=...  /search/boards/?q=...  /search/?q=...
  if (segments[0] === 'search') {
    const q = u.searchParams.get('q') || '';
    const scope = segments[1] === 'pins' ? 'pins' : segments[1] === 'boards' ? 'boards' : 'all';
    return { kind: 'search', segments, query: q, scope };
  }

  // /<user>/<board>/...  vs /<user>/ (profile)
  if (segments.length >= 2 && !RESERVED.has(segments[0]) && !RESERVED.has(segments[1])) {
    return { kind: 'board', segments, username: segments[0], boardSlug: segments[1] };
  }
  if (segments.length === 1 && !RESERVED.has(segments[0])) {
    return { kind: 'profile', segments, username: segments[0] };
  }
  return { kind: 'unknown', segments };
}

/**
 * Resolve a pin.it short link to a canonical pin URL. Requires a network call.
 */
async function resolveShortLink(http, url) {
  const res = await http.getText(url, { maxRedirects: 6 });
  let final = res.url;
  if (res.status >= 300 && res.status < 400 && res.headers && res.headers.location) {
    final = new URL(res.headers.location, url).href;
  }
  const info = classifyPath(final);
  if (info.kind === 'pin' && info.pinId) {
    return { url: `https://www.pinterest.com/pin/${info.pinId}/`, pinId: info.pinId };
  }
  // Follow one more hop if we landed on /pin/<id>/sent/
  if (/\/pin\/([^/]+)/.test(final)) {
    const m = final.match(/\/pin\/([^/?#]+)/);
    if (m) return { url: `https://www.pinterest.com/pin/${m[1]}/`, pinId: m[1] };
  }
  return { url: final, pinId: null };
}

/** Normalize a Pinterest URL into a canonical form used for cache keys. */
function normalizePinterestUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return String(url);
  }
  const info = classifyPath(u.href);
  if (info.kind === 'pin' && info.pinId) {
    return `https://www.pinterest.com/pin/${info.pinId}/`;
  }
  if (info.kind === 'board') {
    return `https://www.pinterest.com/${info.username}/${info.boardSlug}/`;
  }
  if (info.kind === 'profile') {
    return `https://www.pinterest.com/${info.username}/`;
  }
  if (info.kind === 'search') {
    return `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(info.query || '')}`;
  }
  u.hash = '';
  return u.href;
}

/**
 * Detect download mode for a URL.
 * Returns { mode, host, ... } where mode is one of:
 * pin | pin_related | board | profile | search | short | website
 */
function detect(url) {
  const host = hostOf(url);
  if (!isPinterestHost(url)) {
    return { mode: 'website', host, pinterest: false };
  }
  const info = classifyPath(url);
  switch (info.kind) {
    case 'short':
      return { mode: 'short', host, pinterest: true, url };
    case 'pin':
      return { mode: 'pin', host, pinterest: true, pinId: info.pinId, url, info };
    case 'search':
      return { mode: 'search', host, pinterest: true, query: info.query, scope: info.scope, url, info };
    case 'board':
      return { mode: 'board', host, pinterest: true, username: info.username, boardSlug: info.boardSlug, url, info };
    case 'profile':
      return { mode: 'profile', host, pinterest: true, username: info.username, url, info };
    default:
      return { mode: 'website', host, pinterest: true, url };
  }
}

/** Human readable label used in the CLI banner. */
function modeLabel(mode) {
  switch (mode) {
    case 'pin':
      return 'Individual Pin';
    case 'pin_related':
      return 'Individual Pin + Related';
    case 'search':
      return 'Pinterest Search';
    case 'board':
      return 'Pinterest Board';
    case 'profile':
      return 'Pinterest Profile';
    case 'short':
      return 'Pinterest Short Link';
    default:
      return 'Website';
  }
}

module.exports = {
  detect,
  modeLabel,
  classifyPath,
  isPinterestHost,
  normalizePinterestUrl,
  resolveShortLink,
  PIN_HOSTS,
};

'use strict';

/**
 * Vercel serverless function: POST /api/scan
 * Body: { url, maxPages?, maxScrolls?, timeout?, ... }
 * Returns JSON: { mode, modeLabel, discovered, items: [...] }
 */
const { scan } = require('../lib/core');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    return res.end('Method Not Allowed');
  }

  let body = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
  } catch {
    res.statusCode = 400;
    return res.end(JSON.stringify({ error: 'invalid JSON body' }));
  }

  try {
    const result = await scan(body.url, body);
    res.statusCode = result.error ? 400 : 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(result));
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: err && err.message ? err.message : String(err) }));
  }
};
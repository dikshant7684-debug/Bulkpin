'use strict';

/**
 * Vercel serverless function: POST /api/download
 * Body: { url, items: [...], concurrency?, ... }
 *
 * Vercel is read-only and stateless, so instead of saving to disk + polling a
 * job, this downloads every selected item into memory and streams back a ZIP.
 * The browser then saves that single .zip (see public/app.js).
 */
const { downloadToZip } = require('../lib/core');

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

  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ error: 'items is required' }));
  }

  try {
    const { zip, summary } = await downloadToZip(body.url, items, body);

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="images.zip"');
    res.setHeader('Content-Length', zip.length);
    res.setHeader('X-Download-Summary', JSON.stringify(summary));
    res.setHeader('Cache-Control', 'no-store');
    res.end(zip);
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: err && err.message ? err.message : String(err) }));
  }
};
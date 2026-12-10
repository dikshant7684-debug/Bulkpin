'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWrite, ensureDir, nowISO } = require('./util');

/**
 * Write metadata.json and report.json for a run.
 * metadata.json -> per-pin records
 * report.json   -> run statistics, coverage and failures
 */
function writeMetadata(dir, records) {
  ensureDir(dir);
  const file = path.join(dir, 'metadata.json');
  atomicWrite(file, JSON.stringify({ generatedAt: nowISO(), count: records.length, pins: records }, null, 2));
  return file;
}

function writeReport(dir, report) {
  ensureDir(dir);
  const file = path.join(dir, 'report.json');
  atomicWrite(file, JSON.stringify(Object.assign({ generatedAt: nowISO() }, report), null, 2));
  return file;
}

module.exports = { writeMetadata, writeReport };

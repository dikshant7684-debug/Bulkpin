#!/usr/bin/env node
/* pinterest-image-downloader — entry point.
 * Modes: Pinterest search / pin (+ related) / board / profile / generic website.
 * Modular implementation lives in ./src. */
'use strict';

require('./src/cli')
  .main(process.argv.slice(2))
  .catch((err) => {
    const msg = err && err.stack ? err.stack : String(err);
    console.error(msg);
    process.exit(1);
  });

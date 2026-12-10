'use strict';
/* Test that Downloader.run() stops pulling new items once stopped. */
const { Downloader } = require('./src/downloader');

const fakeHttp = {
  timeout: 1000,
  async request(url) {
    await new Promise(r => setTimeout(r, 10));
    // 1x1 transparent PNG
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    return { status: 200, body: png, contentType: 'image/png', headers: {}, url };
  },
};

async function main() {
  const dl = new Downloader(fakeHttp, { concurrency: 2 });
  const items = Array.from({ length: 20 }, (_, i) => ({
    pinId: 'p' + i,
    url: 'http://x/' + i + '.png',
    candidates: ['http://x/' + i + '.png'],
  }));
  let started = 0;
  const res = await dl.run(items, () => {
    started++;
    if (started === 4) dl.stop();
  });
  console.log('items processed =', res.length, 'of', items.length);
  console.log(res.length < items.length ? 'DOWNLOADER STOP OK' : 'DOWNLOADER STOP FAIL');
}

main();

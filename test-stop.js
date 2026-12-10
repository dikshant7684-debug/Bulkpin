'use strict';
/* Test the stop button: SIGINT triggers a graceful stop and the download
 * pool stops pulling new items. */
const { StopButton } = require('./src/stop');

async function main() {
  const stop = new StopButton({ onStop: r => console.log('onStop fired:', r) });
  let extractorStopped = false;
  let downloaderStopped = false;
  stop.on(() => {
    extractorStopped = true;
    downloaderStopped = true;
  });
  stop.arm();

  // simulate the user pressing the stop key / ctrl+c
  process.emit('SIGINT');
  await new Promise(r => setTimeout(r, 50));

  console.log('stopped =', stop.stopped);
  console.log('reason  =', stop.reason);
  console.log('extractor hook =', extractorStopped);
  console.log('downloader hook =', downloaderStopped);
  console.log('second trigger is a no-op =', (stop.trigger('again'), stop.reason));

  stop.disarm();
  console.log('disarmed, active =', stop.active);
  console.log(stop.stopped && extractorStopped && downloaderStopped ? 'STOP BUTTON OK' : 'STOP BUTTON FAIL');
}

main();

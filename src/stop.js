'use strict';

/**
 * Terminal stop control ("stop button").
 *
 * - On a TTY the process switches stdin to raw mode so a single keypress
 *   stops the run without waiting for Enter: `s`, `q` or Ctrl+C.
 * - Off a TTY (piped output) only SIGINT is honoured.
 *
 * The stop is graceful: the caller decides what to abort (extraction
 * pagination, download pool) and the run still writes metadata/report.
 */
class StopButton {
  constructor(opts = {}) {
    this.onStop = typeof opts.onStop === 'function' ? opts.onStop : () => {};
    this.listeners = [];
    this.stopped = false;
    this.reason = '';
    this.active = false;
    this._raw = false;
    this._onData = null;
    this._onSigint = null;
  }

  /** Register an extra listener (extractor / downloader abort hooks). */
  on(fn) {
    if (typeof fn === 'function') this.listeners.push(fn);
    return this;
  }

  /** Listen for stop signals. Safe to call once. */
  arm() {
    if (this.active) return this;
    this.active = true;

    this._onSigint = () => this.trigger('SIGINT');
    process.on('SIGINT', this._onSigint);

    const stdin = process.stdin;
    if (stdin && stdin.isTTY) {
      if (typeof stdin.setRawMode === 'function') {
        try {
          stdin.setRawMode(true);
          this._raw = true;
        } catch {
          this._raw = false;
        }
      }
      stdin.resume();
      this._onData = chunk => {
        const key = chunk.toString('utf8').toLowerCase();
        if (key.includes('\x03') || key.includes('s') || key.includes('q')) this.trigger('keypress');
      };
      stdin.on('data', this._onData);
    }

    if (this.stopped) this.onStop(this.reason);
    return this;
  }

  /** Request a graceful stop. Only the first call has an effect. */
  trigger(reason = 'user') {
    if (this.stopped) return;
    this.stopped = true;
    this.reason = reason;
    for (const fn of this.listeners) {
      try {
        fn(reason);
      } catch {
        /* never let a stop hook throw */
      }
    }
    try {
      this.onStop(reason);
    } catch {
      /* never let the stop path throw */
    }
  }

  /** Restore the terminal to its normal state. */
  disarm() {
    if (!this.active) return;
    this.active = false;
    if (this._onSigint) process.removeListener('SIGINT', this._onSigint);
    if (this._onData) process.stdin.removeListener('data', this._onData);
    this._onData = null;
    this._onSigint = null;
    if (this._raw) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        /* ignore */
      }
      this._raw = false;
    }
    try {
      process.stdin.pause();
    } catch {
      /* ignore */
    }
  }
}

module.exports = { StopButton };

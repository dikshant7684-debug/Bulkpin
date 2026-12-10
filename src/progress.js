'use strict';

const CHARS = {
  full: '█',
  empty: '░',
};

/**
 * Terminal UI: banner, staged checkmark lines, progress bar and live stats.
 * Falls back to plain line output when stdout is not a TTY or color is off.
 */
class Progress {
  constructor(opts = {}) {
    this.color = opts.color !== false && process.stdout.isTTY;
    this.lines = [];
    this.stageIndex = 0;
    this.total = 0;
    this.done = 0;
    this.stats = {};
    this.status = '';
    this.active = false;
  }

  _c(code, text) {
    return this.color ? `[${code}m${text}[0m` : text;
  }

  banner(text) {
    this.clear();
    console.log(this._c('36', '╔══════════════════════════════════════════╗'));
    console.log(this._c('36', '║  ' + text.padEnd(40) + ' ║'));
    console.log(this._c('36', '╚══════════════════════════════════════════╝'));
  }

  /** Print a checkmark stage line. */
  stage(label, detail) {
    const mark = this._c('32', '✓');
    const line = `  ${mark} ${label}${detail ? ' — ' + detail : ''}`;
    console.log(line);
    this.stageIndex++;
  }

  warn(label, detail) {
    console.log(`  ${this._c('33', '!')} ${label}${detail ? ' — ' + detail : ''}`);
  }

  fail(label, detail) {
    console.log(`  ${this._c('31', '✗')} ${label}${detail ? ' — ' + detail : ''}`);
  }

  info(text) {
    console.log('  ' + text);
  }

  setTotal(n) {
    this.total = n || 0;
  }

  setStats(stats) {
    this.stats = stats || {};
  }

  setStatus(text) {
    this.status = text || '';
  }

  tick() {
    this.done++;
    this.render();
  }

  render() {
    if (!this.color || !this.total) return;
    const width = 20;
    const ratio = Math.max(0, Math.min(1, this.done / this.total));
    const filled = Math.round(ratio * width);
    const bar = CHARS.full.repeat(filled) + CHARS.empty.repeat(width - filled);
    const pct = Math.round(ratio * 100);
    const stats = this.stats;
    const parts = [];
    if (stats.pinsDiscovered != null) parts.push(`pins ${stats.pinsDiscovered}`);
    if (stats.mainPins != null) parts.push(`main ${stats.mainPins}`);
    if (stats.relatedPins != null) parts.push(`related ${stats.relatedPins}`);
    if (stats.downloaded != null) parts.push(`downloaded ${stats.downloaded}`);
    if (stats.duplicates != null) parts.push(`duplicates ${stats.duplicates}`);
    if (stats.failed != null) parts.push(`failed ${stats.failed}`);
    if (stats.hint) parts.push(stats.hint);
    const line = `  [${bar}] ${String(pct).padStart(3)}%  ${parts.join('  ')}${this.status ? '  ' + this.status : ''}`;
    if (this._last !== line) {
      this._last = line;
      process.stdout.write('\r' + line);
    }
  }

  finishLine(text) {
    if (this.color) process.stdout.write('\n');
    console.log(text);
  }

  clear() {
    if (this.color && this.active) {
      process.stdout.write('\r[K');
      this.active = false;
    }
  }
}

module.exports = { Progress };

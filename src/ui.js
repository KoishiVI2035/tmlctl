import readline from 'node:readline';
import readlinePromises from 'node:readline/promises';

const USE_COLOR = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);

const wrap = (code) => (s) => (USE_COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));

export const style = {
  bold: wrap('1'),
  dim: wrap('2'),
  cyan: wrap('36'),
  green: wrap('32'),
  yellow: wrap('33'),
  red: wrap('31'),
  gray: wrap('90'),
};

export class CancelledError extends Error {
  constructor() {
    super('Cancelled');
    this.code = 'CANCELLED';
  }
}

export function isInteractive() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * Compute terminal display width of a string (ignoring ANSI escapes, counting CJK as width 2).
 */
export function displayWidth(str) {
  const plain = String(str).replace(/\x1b\[[0-9;]*m/g, '');
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0x20000 && cp <= 0x2fffd)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

function padEndDisplay(str, target) {
  const diff = target - displayWidth(str);
  return diff > 0 ? String(str) + ' '.repeat(diff) : String(str);
}

/**
 * Render an aligned borderless table for CLI listings.
 */
export function formatTable(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[i] ?? ''))),
  );
  const lines = [];
  lines.push(headers.map((h, i) => style.dim(padEndDisplay(h, widths[i]))).join('  '));
  lines.push(style.gray(widths.map((w) => '─'.repeat(w)).join('──')));
  for (const row of rows) {
    lines.push(row.map((cell, i) => padEndDisplay(cell ?? '', widths[i])).join('  '));
  }
  return lines.join('\n');
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function formatDate(msOrSec) {
  if (!msOrSec) return '-';
  const ms = msOrSec < 1e12 ? msOrSec * 1000 : msOrSec;
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
}

export function renderProgress(label, { pct = 0, done = 0, total = 0 }) {
  if (!process.stdout.isTTY) return;
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  const filled = Math.round(clamped / 5);
  const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
  const detail = total ? `${formatBytes(done)} / ${formatBytes(total)}` : `${clamped}%`;
  process.stdout.write(`\r  ${label}  [${style.cyan(bar)}] ${String(clamped).padStart(3)}%  ${style.dim(detail)}\x1b[K`);
}

export function clearProgressLine() {
  if (process.stdout.isTTY) process.stdout.write('\r\x1b[K');
}

/**
 * Interactive single-choice arrow-key selector (zero dependencies).
 */
export function selectOne(title, options, initialIndex = 0) {
  if (!isInteractive()) {
    throw new Error('Interactive selection requires a TTY terminal. Pass explicit flags instead.');
  }
  if (!options.length) throw new Error('No options available');

  return new Promise((resolve, reject) => {
    let cursor = Math.max(0, Math.min(options.length - 1, initialIndex));
    let renderedLines = 0;

    const render = () => {
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A\x1b[J`);
      }
      const lines = [
        `${style.cyan('?')} ${style.bold(title)} ${style.dim('(↑/↓ move, Enter confirm, Esc cancel)')}`,
      ];
      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        const pointer = i === cursor ? style.cyan('❯') : ' ';
        const label = i === cursor ? style.bold(opt.label) : opt.label;
        const hint = opt.hint ? `  ${style.dim(opt.hint)}` : '';
        lines.push(`  ${pointer} ${label}${hint}`);
      }
      process.stdout.write(lines.join('\n') + '\n');
      renderedLines = lines.length;
    };

    const cleanup = () => {
      process.stdin.off('keypress', onKey);
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\x1b[?25h');
    };

    const onKey = (_, key = {}) => {
      if (key.ctrl && key.name === 'c') {
        cleanup();
        reject(new CancelledError());
        return;
      }
      if (key.name === 'escape' || key.name === 'q') {
        cleanup();
        reject(new CancelledError());
        return;
      }
      if (key.name === 'up' || key.name === 'k') {
        cursor = (cursor - 1 + options.length) % options.length;
        render();
      } else if (key.name === 'down' || key.name === 'j') {
        cursor = (cursor + 1) % options.length;
        render();
      } else if (key.name === 'return') {
        cleanup();
        resolve(options[cursor].value);
      }
    };

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write('\x1b[?25l');
    process.stdin.on('keypress', onKey);
    render();
  });
}

/**
 * Interactive multi-choice selector with Space toggling and "a" select-all toggle.
 */
export function selectMulti(title, options) {
  if (!isInteractive()) {
    throw new Error('Interactive selection requires a TTY terminal. Pass explicit flags instead.');
  }
  if (!options.length) return Promise.resolve([]);

  return new Promise((resolve, reject) => {
    let cursor = 0;
    const selected = new Set(options.map((o, i) => (o.selected ? i : -1)).filter((i) => i >= 0));
    let renderedLines = 0;

    const render = () => {
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A\x1b[J`);
      }
      const lines = [
        `${style.cyan('?')} ${style.bold(title)} ${style.dim('(↑/↓ move, Space toggle, a all, Enter save)')}`,
      ];
      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        const pointer = i === cursor ? style.cyan('❯') : ' ';
        const box = selected.has(i) ? style.green('[✓]') : style.dim('[ ]');
        const label = i === cursor ? style.bold(opt.label) : opt.label;
        const hint = opt.hint ? `  ${style.dim(opt.hint)}` : '';
        lines.push(`  ${pointer} ${box} ${label}${hint}`);
      }
      lines.push(style.dim(`  Selected: ${selected.size} / ${options.length}`));
      process.stdout.write(lines.join('\n') + '\n');
      renderedLines = lines.length;
    };

    const cleanup = () => {
      process.stdin.off('keypress', onKey);
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\x1b[?25h');
    };

    const onKey = (_, key = {}) => {
      if ((key.ctrl && key.name === 'c') || key.name === 'escape' || key.name === 'q') {
        cleanup();
        reject(new CancelledError());
        return;
      }
      if (key.name === 'up' || key.name === 'k') {
        cursor = (cursor - 1 + options.length) % options.length;
        render();
      } else if (key.name === 'down' || key.name === 'j') {
        cursor = (cursor + 1) % options.length;
        render();
      } else if (key.name === 'space') {
        if (selected.has(cursor)) selected.delete(cursor);
        else selected.add(cursor);
        render();
      } else if (key.name === 'a') {
        if (selected.size === options.length) selected.clear();
        else for (let i = 0; i < options.length; i++) selected.add(i);
        render();
      } else if (key.name === 'return') {
        cleanup();
        resolve([...selected].sort((a, b) => a - b).map((i) => options[i].value));
      }
    };

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write('\x1b[?25l');
    process.stdin.on('keypress', onKey);
    render();
  });
}

export async function promptText(label, defaultValue = '') {
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const suffix = defaultValue ? ` ${style.dim(`(${defaultValue})`)}` : '';
    const answer = (await rl.question(`${style.cyan('?')} ${label}${suffix}: `)).trim();
    return answer || defaultValue;
  } finally {
    rl.close();
  }
}

export async function confirm(label, defaultYes = true) {
  if (!isInteractive()) return defaultYes;
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const hint = defaultYes ? 'Y/n' : 'y/N';
    const answer = (await rl.question(`${style.cyan('?')} ${label} ${style.dim(`[${hint}]`)} `)).trim().toLowerCase();
    if (!answer) return defaultYes;
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

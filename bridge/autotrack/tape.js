// Chain tape (Nov 2026): every quote the autotrack takes is appended to a gzip CSV per
// underlying per day, in the ThetaData download's layout —
//   <dir>/0dte/<SYMBOL>/<YYYY-MM-DD>.csv.gz     tracked legs every minute, ±1% band every 5
//   <dir>/45dte/<SYMBOL>/<YYYY-MM-DD>.csv.gz    tracked 45DTE legs at 15:45
// — so the replay and backtest tools read our own history the same way as the bought
// month, and it keeps growing after the ThetaData subscription is cancelled. Each append
// is its own gzip member (a gzip file may hold many; gunzip reads them as one stream),
// so nothing is rewritten and a crash loses one minute at most.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { TAPE_HEAD, tapeLines, tapeSymbol } from './plan.js';

export function appendTape(dir, kind, et, quotes) {
  const byU = new Map();
  for (const q of quotes || []) {
    if (!q || !(q.ask > 0)) continue;
    const u = tapeSymbol(q.underlying);
    if (!byU.has(u)) byU.set(u, []);
    byU.get(u).push(q);
  }
  let rows = 0;
  for (const [u, qs] of byU) {
    const lines = tapeLines(qs, et);
    if (!lines.length) continue;
    const base = path.join(dir, kind, u);
    fs.mkdirSync(base, { recursive: true });
    const file = path.join(base, `${et.iso}.csv.gz`);
    const head = fs.existsSync(file) ? '' : TAPE_HEAD + '\n';
    fs.appendFileSync(file, zlib.gzipSync(head + lines.join('\n') + '\n'));
    rows += lines.length;
  }
  return rows;
}

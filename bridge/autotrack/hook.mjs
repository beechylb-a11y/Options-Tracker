// node --import ./autotrack/hook.mjs autotrack.js — registers resolve.mjs (needs Node 20.6+).
import * as mod from 'node:module';
if (typeof mod.register !== 'function') {
  console.error(`[autotrack] Node ${process.version} is too old: the timed scans need Node 20.6 or newer (brew upgrade node).`);
  process.exit(1);
}
mod.register('./resolve.mjs', import.meta.url);

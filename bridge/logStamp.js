// Time-stamp the bridge log (Dec 2026). /tmp/ib-bridge.log had no times, so a 10197
// "competing live session" block could not be tied to the 10:00 ET scan it may have cost.
// Every console line gets "<ISO UTC> <HH:MM ET>" in front; ET because the market runs on it.
const etFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false });
export function stamp(now = new Date()) {
  const et = etFmt.format(now).replace(/^24/, '00');
  return `${now.toISOString()} ${et}ET`;
}
for (const k of ['log', 'warn', 'error']) {
  const orig = console[k].bind(console);
  console[k] = (...a) => orig(stamp(), ...a);
}

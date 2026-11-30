// Resolve hook for the autotrack daemon (Nov 2026): the scan code under client/src is
// written for Vite, which finds '../engine/calc0dte' without its '.js'. Node does not.
// This retries such a relative import with '.js' (then '/index.js'), so the daemon runs
// the app's own scan code unchanged instead of a copy that could drift.
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (e) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[cm]?jsx?$/.test(specifier)) {
      for (const ext of ['.js', '/index.js']) {
        try { return await next(specifier + ext, context); } catch { /* try the next */ }
      }
    }
    throw e;
  }
}

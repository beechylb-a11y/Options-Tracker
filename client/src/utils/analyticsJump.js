// Open the Analytics page at a section (Dec 2026): the Dashboard's Analytics tiles ask
// for one, the page takes it once on mount.
let pending = null;
export const requestAnalyticsSection = id => { pending = id || null; };
export const takeAnalyticsSection = () => { const s = pending; pending = null; return s; };

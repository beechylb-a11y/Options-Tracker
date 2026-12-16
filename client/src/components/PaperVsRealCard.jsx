import React, { useMemo } from 'react';
import { paperVsReal, paperVsRealRead, PVR_MIN } from '../utils/paperVsReal.js';
import { fmt$ } from '../utils/format';

const C = { grey: 'var(--c-8b949e)', text: 'var(--c-e6edf3)', amber: 'var(--c-d29922)', green: 'var(--c-3fb950)', red: 'var(--c-f85149)' };
const MONO = 'JetBrains Mono, SF Mono, Menlo, monospace';
const r2 = v => (v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2) + 'R');

const ROWS = [
  ['Closed trades', s => (s.n || '—')],
  ['Win rate', s => (s.winPct == null ? '—' : s.winPct + '%')],
  ['Average win', s => fmt$(s.avgWin)],
  ['Average loss', s => fmt$(s.avgLoss)],
  ['Per trade', s => fmt$(s.expectancy)],
  ['Average R', s => r2(s.avgR)],
  ['Profit factor', s => (s.profitFactor == null ? '—' : s.profitFactor.toFixed(2) + '×')],
  ['Entry slippage / contract', s => (s.slippageDollars == null ? '—' : fmt$(s.slippageDollars))],
  ['Realised', s => fmt$(s.total)],
];

/**
 * Paper beside real money on the same engine. The expectation is that they read the
 * same; the thing most likely to separate them is what a fill costs, so slippage sits
 * in the table rather than in another card.
 */
export default function PaperVsRealCard({ tradeLog = [], accounts = [] }) {
  const c = useMemo(() => paperVsReal(tradeLog, accounts), [tradeLog, accounts]);
  const read = paperVsRealRead(c);
  const mixNote = c.mix.onlyReal.length || c.mix.onlyPaper.length
    ? `Different books: ${c.mix.onlyReal.length ? `${c.mix.onlyReal.join(', ')} only on real money` : ''}`
      + `${c.mix.onlyReal.length && c.mix.onlyPaper.length ? '; ' : ''}`
      + `${c.mix.onlyPaper.length ? `${c.mix.onlyPaper.join(', ')} only on paper` : ''}. `
      + 'A different mix of names can move these numbers on its own.'
    : '';
  return (
    <section className="card" data-testid="paper-vs-real" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div>
        <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: C.text }}>Paper against real money</h3>
        <p style={{ margin: '4px 0 0', fontSize: 12.5, color: C.grey, maxWidth: '84ch' }}>
          Same engine, same rules. A paper fill is handed to you and a real one has to be met, so if the two
          separate, the spread is the first place to look — which is why entry slippage is in the table.
          Archived accounts are left out, as they are everywhere else.
        </p>
      </div>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead>
          <tr style={{ color: C.grey, textAlign: 'right' }}>
            <th style={{ textAlign: 'left', fontWeight: 600, padding: '4px 0' }} />
            <th style={{ fontWeight: 600, padding: '4px 8px' }}>Paper</th>
            <th style={{ fontWeight: 600, padding: '4px 8px' }}>Real money</th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map(([label, get]) => (
            <tr key={label} style={{ borderTop: '1px solid var(--c-21262d)' }}>
              <td style={{ padding: '5px 0', color: C.grey }}>{label}</td>
              <td style={{ padding: '5px 8px', textAlign: 'right', fontFamily: MONO, color: C.text }}>{get(c.paper)}</td>
              <td style={{ padding: '5px 8px', textAlign: 'right', fontFamily: MONO, color: C.text }}>{get(c.real)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p data-testid="pvr-read" style={{ margin: 0, fontSize: 13, color: c.ready && c.gap && c.gap.real ? C.amber : C.text }}>{read}</p>
      {c.untagged > 0 && (
        <p data-testid="pvr-untagged" style={{ margin: 0, fontSize: 12.5, color: C.amber }}>
          {c.untagged} closed trade{c.untagged === 1 ? ' has' : 's have'} no account and {c.untagged === 1 ? 'is' : 'are'} counted
          on neither side. Tag {c.untagged === 1 ? 'it' : 'them'} in Settings › Data.
        </p>
      )}
      {mixNote && <p data-testid="pvr-mix" style={{ margin: 0, fontSize: 12.5, color: C.grey }}>{mixNote}</p>}
      {!c.ready && (
        <p style={{ margin: 0, fontSize: 12.5, color: C.grey }}>
          It reads once each side has {PVR_MIN} closed trades. Until then the two columns are worth watching, not comparing.
        </p>
      )}
    </section>
  );
}

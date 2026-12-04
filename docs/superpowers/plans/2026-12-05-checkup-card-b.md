# 45DTE check-up card, direction B — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild `CheckupCard` as a summary bar (header + four KPI tiles) over Story / Risk / Payoff / Orders tabs, with one plan number, one stop/target pair, one day count, and the roll's money shown as a ledger; fix two Roll tab labels.

**Architecture:** New pure helper `engine/checkupStory.js` turns `rollChain` + `review45` metrics into story steps, totals and KPI tiles. `rollChain` links gain each old ticket's entry and close prices. `CheckupCard` becomes a thin layout over those helpers and the existing gauges/charts, which move into tabs unchanged.

**Tech Stack:** React + Vite, vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-05-checkup-card-b-design.md`

## Global Constraints
- No engine rule change; same data (`review45` metrics, `rollChain`, attribution).
- Stop/target on the card = the position's (`banked + stop$`, `banked + target$`); the ticket's own appear only in Payoff, labelled "this spread".
- Plan = today's (`banked + plan$`) only; the plan chart in Payoff keeps its curve but drops the "plan at close" label.
- Days = calendar days to the manage date (`daysToClose`); no "day x of y" and no "n days left" elsewhere on the card.
- Dates in New York time; a roll's date = the `TWS roll fill YYYY-MM-DD` in the old ticket's close notes when present, else its Close Date.
- Tab choice remembered in `localStorage` key `checkup-tab-v1`, wrapped in try/catch; default `story`.
- Vision and Solid both; under 760 px the tiles go 2×2.
- Tests: `cd client && npx vitest run`; build `npx vite build`.
- Branch order: the Orders tab uses `OrderActions` from branch `roll-orders`; rebase this branch onto `roll-orders` before Task 4 and merge after it.

## Review Focus
1. **A ticket never rolled**: no Banked tile (Max profit instead), Story = open → today. Test in Task 3.
2. **Two rolls**: Story shows every link oldest first, Banked tile sums both. Test in Task 2.
3. **No live marks** (`review.action === 'unknown'`, `pnl$` null): tiles show "—", Story shows entries only, no NaN. Test in Task 3.
4. **Debit structure** (calendar, debit vertical): Story says "Bought … db" and the totals line reads "debit paid · value now". Test in Task 2.
5. **Old ticket missing from Decisions** (`link.found === false`): step shows "TICKET-n" with realised only, no prices. Test in Task 2.

---

### Task 1: Roll chain links carry prices and the NY roll date

**Files:**
- Modify: `client/src/engine/rollChain.js` (`rollChain` links)
- Test: `client/src/__tests__/rollChain.test.jsx` (add cases)

**Interfaces:**
- Produces: each link gains `entry: number|null` (old ticket's `Net Debit/Credit`, signed: credit +, debit −), `closePx: number|null` (qty-weighted `Close Price` of its Closes rows), `rollYmd: 'YYYYMMDD'` (`TWS roll fill (\d{4}-\d{2}-\d{2})` in those close notes, else `closeYmd`).

- [ ] **Step 1:** Tests: SPX chain (decision 76 net `51.60`, close row Close Price `68.60`, notes `… TWS roll fill 2026-12-02 15:41 ET …`, Close Date `2026-12-03`) → `entry 51.6`, `closePx 68.6`, `rollYmd '20261202'`; without the TWS text → `rollYmd '20261203'`; missing decision → `entry null`.
- [ ] **Step 2:** Run `npx vitest run src/__tests__/rollChain.test.jsx` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `rollChain: entry and close prices per link, roll date from the TWS fill`.

### Task 2: Story, totals and KPI tiles as pure data

**Files:**
- Create: `client/src/engine/checkupStory.js`
- Test: `client/src/__tests__/checkupStory.test.js`

**Interfaces:**
- Consumes: link fields (Task 1); metrics `{ pnl$, ncd, isCredit, entryYmd, daysToClose, target$, stop$, plan$, attribution, nearExp, closeDte, pace }`; `chain.banked`; `qtyOpen`; `nearShortCushion` (pts).
- Produces:
  - `storySteps(chain, m, q) -> [{ ymd, verb: 'Sold'|'Bought'|'Closed'|'Worth', what: string, px: number|null, side: 'cr'|'db'|null, pnl: number|null, note: string|null }]` — per link: open step then close step (`note` = `roll 4.50 cr` from `link.net`), then the open ticket's open step, then `Worth` today (`px` = mark per share, `pnl` = `m.pnl$`).
  - `storyTotals(chain, m, q) -> { inPx, outPx, position }` — credit: `inPx` = first entry + Σ roll nets (= `chain.basis` when present), `outPx` = mark now; `position` = `m.pnl$ + banked`.
  - `kpiTiles(chain, m, q, cushionPts) -> [{ id: 'position'|'spread'|'banked'|'maxProfit'|'manage', label, value, sub, tone }]`.

- [ ] **Step 1:** Tests with the SPX numbers: steps `Sold 8 Jan 51.60 cr` (24 Nov) · `Closed 8 Jan 68.60 db, pnl −1702.60, note 'roll 4.50 cr'` (2 Dec) · `Sold 15 Jan 73.10 cr` (2 Dec) · `Worth 56.85, pnl 1625`; totals `inPx 56.10, outPx 56.85, position −77.60`; tiles `position −$78 · ahead of plan`, `spread +$1,625 · 73.10 → 56.85`, `banked −$1,703 · 8 Jan, 51.60 → 68.60`, `manage 25 Dec · 20 days · 163 pts cushion`. Plus: two rolls (both links, banked summed); debit calendar wording (`Bought … db`, totals labelled debit); link `found:false` → `TICKET-34`, `px null`; never rolled → no banked tile, a `maxProfit` tile.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `engine: check-up story steps, totals and tiles`.

### Task 3: `CheckupCard` as summary bar + tabs

**Files:**
- Modify: `client/src/components/Checkup45.jsx` (`CheckupCard` ~373–502; `summaryLine` stays exported but is no longer rendered)
- Modify: `client/src/components/CheckupVisual.jsx` (`PnlMeter` gains `compact` — position only, today's plan tick, no per-roll rows; `ClockGauge` shows calendar days only)
- Modify: `client/src/styles/vision.css` (tabs and tile grid, 2×2 under 760 px)
- Test: `client/src/__tests__/checkupCardB.test.jsx`; update `checkup45.test.jsx`, `rollChain.test.jsx` where they assert removed text.

**Interfaces:**
- Consumes: Task 2 helpers; existing `PnlMeter`, `CushionGauge`, `ClockGauge`, `PriceMap`, `Triggers`, `Reasons`, `PnLChart`, `Waterfall`, `StrikeStrip`, `RollPlan`, `TradeDetail`.
- Produces test ids: `checkup-card`, `checkup-title`, `checkup-reason`, `checkup-action`, `kpi-position|kpi-spread|kpi-banked|kpi-maxProfit|kpi-manage`, `checkup-tab-story|risk|payoff|orders`, `story-steps`, `story-totals`, `story-moved`.
- Layout: header (ActionBadge · title · `checkup-reason` = `rv.reasons[0] || rv.headline` · action button opening the existing roll/close flow); tiles; tabs. Story = steps + totals + "what moved it" rows from `breakdown()`. Risk = compact `PnlMeter` + `CushionGauge` + `ClockGauge` + `Reasons` + warnings + steps + rule line. Payoff = `PriceMap` + `Triggers` + `PnLChart` + `Waterfall` + this-spread target/stop chips + "Payoff diagram and live P&L →". Orders = working orders for the ticket read-only (`positionOrders`) until Task 4.

- [ ] **Step 1:** Tests: SPX row → reason contains `38Δ`; four tiles with the Task 2 values; Story tab default; clicking Risk shows one `stop −$9,013` and one `target +$1,952`, and the text `−$1,474` once and `−$10` nowhere; tab survives a re-render via `localStorage`; never-rolled row shows `kpi-maxProfit`; `action 'unknown'` row renders `—` and no `NaN`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; update the two older test files' assertions to the new ids.
- [ ] **Step 4:** Run the three files → PASS.
- [ ] **Step 5:** Commit `check-up card: summary bar and tabs (direction B)`.

### Task 4: Orders tab with cancel / amend

**Files:**
- Modify: `client/src/components/Checkup45.jsx` (Orders tab)
- Test: extend `client/src/__tests__/checkupCardB.test.jsx`

**Interfaces:**
- Consumes (branch `roll-orders`): `<OrderActions ticket notes rowIndex account />`, `targetStatus`; the tab label `Orders · n to fix` where n = 1 when `targetStatus().fix` plus strays on this ticket's old legs.

- [ ] **Step 0:** `git rebase roll-orders`; full suite green.
- [ ] **Step 1:** Test: SPX row with a stray 8 Jan target → tab reads `Orders · 1 to fix`, shows the red `legs not held` pill with Cancel.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement (move the `OrderActions` placed by `roll-orders` Task 7 from under the next step into this tab). **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `check-up card: Orders tab with cancel and amend`.

### Task 5: Roll tab labels, full verification, mock-up shots

**Files:**
- Modify: `client/src/components/TicketVisual.jsx:249` (spot label `{spot}` → `spot.toFixed(2)`)
- Modify: `client/src/components/OrderTicket.jsx:822` (label: `changedLegs ? \`Legs — old → new (${changedLegs} strike${changedLegs>1?'s':''} move)\` : 'Legs — strikes unchanged · expiry moves'`)
- Test: `client/src/__tests__/rollLabels.test.jsx`

- [ ] **Step 1:** Tests: spot 626.280029296875 renders `626.28`; 0 changed legs renders `strikes unchanged · expiry moves`; 2 renders `(2 strikes move)`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `cd client && npx vitest run` all pass; `npx vite build` clean.
- [ ] **Step 5:** Headless shots of the card (Vision 1600 px, Solid, 760 px) for Vasa.
- [ ] **Step 6:** Commit `roll tab: rounded spot label, clearer legs label`.

# Roll staging and order lifecycle — design (5 Dec 2026)

Branch `roll-orders` (PR 1 of 2; the check-up card redesign is PR 2, `roll-card-clarity`).

## Why
A roll is logged by hand, the roll order is copy-text only, and nothing goes to TWS after it.
Worse, a GTC profit target staged for the old expiry stays in TWS after a roll: if it fills it
opens a position. 45DTE targets are already staged GTC (`EnginePanel` passes `tif='GTC'`), but
nothing follows them through rolls, partial closes, target changes or hand closes. Vasa wants
the app to stage the roll, stage the new target, and cancel or amend working orders on a click.

## Rule change (Vasa, 5 Dec, in session `01CVjbu5wWxxVygq5m`)
Old: "Staged TWS orders are always transmit=false."
New: **Opening orders are staged untransmitted. Cancels, and amendments to working closing
orders, are sent on an explicit confirm in the app.** Stops are still never sent.
To update in `CLAUDE.md` on this branch; the master records it in `MASTER-SESSION.md`.

## Goals
1. **Stage the roll** from the Roll tab: the four-leg (two-expiry) combo at the limit already on
   the Roll order panel, DAY, transmit=false. Button next to Copy.
2. **Stage the new target after the roll is logged** (fill pulled by ⚡ TWS fill or typed): the
   new ticket's profit target as its own GTC closing order, transmit=false.
3. **Target status per open 45DTE ticket**, from the live book: none · staged (not sent) ·
   working · wrong size · wrong price · legs not held. Shown on the check-up card and the
   Open board row.
4. **Cancel / amend on click**, behind a one-tap confirm sheet.

## Non-goals
- No stop orders, ever.
- No change to 0DTE staging (entry DAY + cutoff, target DAY).
- No auto-cancel or auto-amend without a click.
- Orders typed by hand in TWS are flag-only (TWS lets the API change only its own client's orders).

## Anti-goals (a failure even if it works)
- Any click that can open or add risk: an amended closing order larger than the position, a
  "target" priced past the entry, an entry price amended and sent.
- Matching an order to the wrong ticket (a roll keeps the strikes; only the expiry differs).

## Guardrails (agreed 5 Dec)
| Order | Cancel | Amend |
|---|---|---|
| Working **closing** order placed by the bridge | on confirm | price / size on confirm, sent |
| Working **opening** order placed by the bridge | on confirm | staged again, transmit=false |
| Staged, not transmitted (either kind) | on confirm | re-staged, transmit=false |
| Order placed by hand in TWS (other client id) | flag only | flag only |
| Closing order on legs no longer held | on confirm | **not offered** |

- Closing-order size ≤ contracts held on that ticket's legs (from `/api/positions` / live book).
- Closing price must stay a closing price: credit position buys back below the credit taken in
  and above 0; debit position sells above 0 and below max value; on the tick grid (`ticks.js`).
- Confirm sheet: order before → after, account in large type with PAPER / LIVE, one Confirm.
- Every cancel / amend is appended to the ticket's Notes: `TWS order <id> cancelled 2026-12-05
  10:31 ET` / `amended 36.55 → 34.20`.

## Approaches considered
1. **Flag only** — app shows the fix, Vasa does it in TWS. Safest, slow, easy to miss one. Rejected by Vasa.
2. **Cancel on click, replacements staged** — chosen basis, widened by Vasa to amend working closing orders directly.
3. **Amend in place with transmit=false** — rejected: a not-transmitted modification of a live
   order behaves unpredictably in TWS. Amends are sent (transmit=true) re-placements of the same order id.

## How

### Bridge (`bridge/`)
- **Live book orders gain**: `clientId`, `permId`, `account`, `comboLegs` (conId, ratio, action)
  resolved to `legKey` (`expiry|strike|right`) through the conId cache / contract details,
  `transmitted` (false while the order is only staged, from `stagedReg` + status), and the raw
  `contract` / `order` kept in a side map for re-placement. Today `setOrder` keeps symbol,
  action, qty, limit, tif, ref, parentId only — not enough to match legs or re-place.
- **`POST /api/stage-order`** accepts:
  - `kind: 'roll'` — legs on two expiries, no targets, entry = net (credit or debit), DAY. Uses
    `resolveCombo` (already keys legs by `expiry|strike|right`). Summary line names both expiries.
  - `kind: 'target'` — closing order alone: legs of the held position, `side` from the position,
    `price` = target, `tif` GTC, no parent. Refused if legs are not all held in that quantity.
  - All stays transmit=false.
- **`POST /api/cancel-order` `{ orderId, account }`** — only when the order's `clientId` is this
  bridge's `CLIENT_ID`; `ib.cancelOrder`; waits for `Cancelled` / `ApiCancelled` (5 s) and
  answers the final status or the TWS error.
- **`POST /api/amend-order` `{ orderId, lmtPrice?, totalQuantity?, account }`** — same client-id
  check; re-checks the guardrails server-side (size ≤ held, closing price bounds, tick grid);
  re-places the same orderId with the cached contract + order and the changed fields.
  Working order → `transmit: true`. Not-yet-transmitted or opening order → `transmit: false`.
  Waits for the new limit / qty in `openOrder` (5 s).
- Order refs become unique per ticket: `SB T<ticketId> <UND> <strikes> <exp MMDD>` (40 chars max).
  Matching never relies on the ref alone — legs decide; the ref breaks ties.

### App (`client/src/`)
- **`engine/orderMatch.js`** (new, pure): given a ticket (legs with expiry, qty open, entry,
  target price, side) and the live book's orders + positions → `{ status, order, fix }` for
  its target and a list of **stray orders** (working closing orders whose legs no ticket holds).
  Status rules:
  - legs not held: order on legs with zero position → fix = cancel
  - wrong size: closing qty ≠ qty open → fix = amend size to qty open
  - wrong price: |limit − planned target| > one tick → fix = amend price
  - working / staged / none
- **`components/OrderActions.jsx`** (new): status pill + Amend / Cancel buttons + the confirm
  sheet; calls the bridge, then appends the Notes line via the existing ticket update API.
- **Roll tab (`RollOrderPanel.jsx`)**: "Stage roll in TWS" beside Copy, using the panel's legs,
  limit and lots; shows the staged ids and "transmit it in TWS". Before staging, lists any
  working orders on the old legs with Cancel.
- **After logging a roll (`OrderTicket.jsx` roll submit)**: once the new ticket is written, offer
  "Stage the new target" (target from the exit rule on the new basis, GTC). Not automatic.
- **Check-up card + Open board row**: target status pill; strays shown on the Open tab header.

### Tests
- `orderMatch.test.js`: roll case (old target on 8 Jan legs, new ticket on 15 Jan same strikes),
  partial close, price drift, hand-typed order (other client id), no target.
- Bridge unit tests for the guardrail checks (`amendCheck`) and the new `buildStage` kinds.
- `RollOrderPanel` / `OrderActions` render tests with a fake bridge.
- Full suite + `vite build`.

### Bridge change
Yes: after deploy the Mac needs `git pull` + bridge restart. No DB change (refs and notes fit
existing columns).

## Left to the builder
- Where the confirm sheet sits on small screens.
- Exact wording of pills and notes lines.
- Whether a hand-typed order's flag links to the TWS order id or just describes it.

## Open, to check in TWS on paper before relying on it
- That a staged (transmit=false) order shows in `openOrder` with a status we can tell from a
  working one; if not, `stagedReg` alone marks it staged.
- That re-placing a transmitted order with the same id and `transmit: true` amends it on IBKR
  paper (standard API behaviour; confirm once).

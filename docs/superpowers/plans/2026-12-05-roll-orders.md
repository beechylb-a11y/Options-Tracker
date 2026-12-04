# Roll staging and order lifecycle — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stage a roll in TWS from the Roll tab, stage the new target after a roll is logged, show each 45DTE ticket's TWS target status, and cancel / amend working orders on one confirm.

**Architecture:** The bridge's live book learns each order's legs, owner (client id) and account. Pure helpers decide staging shapes (`bridge/stageOrder.js`), amend guardrails (`bridge/orderEdit.js`) and ticket↔order matching (`client/src/engine/orderMatch.js`). New bridge routes cancel and amend. One app component (`OrderActions.jsx`) shows status and runs the confirm sheet; the Roll tab and the check-up card use it.

**Tech Stack:** Node bridge (`@stoqey/ib`), React + Vite client, vitest (bridge modules are tested from `client/src/__tests__`, importing `../../../bridge/x.js`).

**Spec:** `docs/superpowers/specs/2026-12-05-roll-orders-design.md`

## Global Constraints
- Opening orders are staged `transmit: false`. Cancels, and amendments to working closing orders, are sent only after the confirm sheet's Confirm.
- Stops are never sent to TWS.
- The bridge cancels / amends only orders whose `clientId === CLIENT_ID` (env `CLIENT_ID`, default 99). Others: flag only.
- Closing-order size ≤ contracts held on those legs. Closing price: credit position 0 < price < credit taken in; debit position 0 < price < max value (width); on the tick grid (`comboTick`: SPX/SPXW/NDX/NDXP/RUT/RUTW 0.05, else 0.01).
- An order on legs no longer held: cancel only, never amend.
- Order ref format: `SB T<ticketRef> <UND> <strikes asc '/'> <expiry MMDD>`, max 40 chars.
- Every cancel / amend appends one line to the ticket's Notes: `TWS order <id> cancelled <YYYY-MM-DD HH:MM> ET` or `TWS order <id> amended <field> <old> → <new> <YYYY-MM-DD HH:MM> ET`.
- `CLAUDE.md` hard rule replaced with: "Opening orders are staged untransmitted. Cancels, and amendments to working closing orders, are sent on an explicit confirm in the app. Stops are never sent."
- Tests: `cd client && npx vitest run`; build: `npx vite build`; bridge files `node --check`.

## Review Focus
1. **A roll of a 4-leg structure** (condor → 8 legs): TWS combos here take up to 4 legs. Expect the Stage button replaced by "TWS combos take up to 4 legs — roll each side, or key it by hand". Test in Task 2.
2. **An even roll (net 0.00)**: `buildStage` needs a price > 0. Expect "Even roll — set a limit of at least one tick". Test in Task 2.
3. **Partial roll** (2 of 3 contracts): closing qty on the old ticket stays 1 working target → status `wrong size` with amend to 1. Test in Task 3.
4. **Bridge restarted between staging and cancel**: the raw order cache is empty until `reqAllOpenOrders` re-reports; amend must answer "TWS hasn't re-sent this order yet — try again in a few seconds", never place a blank order. Test in Task 4.
5. **Two accounts holding the same legs** (paper + live): matching and size checks use the ticket's account only. Test in Task 3.

---

### Task 1: Live book keeps order legs, owner and account

**Files:**
- Modify: `bridge/index.js` (the `EventName.openOrder` handler ~2917; add `orderRaw` map)
- Modify: `bridge/liveBook.js` (`setOrder` keeps the new fields; unchanged API)
- Create: `bridge/orderLegs.js`
- Test: `client/src/__tests__/orderLegs.test.js`

**Interfaces:**
- Produces: `comboLegsOf(contract, conIdToKey: Map<number,string>) -> [{ key: 'YYYYMMDD|strike|C|P', qty: signedPerLot }] | null` (BUY → +ratio, SELL → −ratio; for a SELL combo order the caller flips signs via `orderLegsSigned(legs, action)`).
- Produces: `orderLegsSigned(legs, action: 'BUY'|'SELL') -> legs` (the position change if filled: BUY combo keeps signs, SELL flips).
- Produces: live book order fields `{ clientId, permId, account, legs: [{key, qty}], staged: boolean }`. `staged` = orderId in `stagedReg` and status not `Submitted`/`PreSubmitted`/`Filled`.
- Produces (index.js): `orderRaw: Map<orderId, { contract, order }>` filled from every `openOrder`.

- [ ] **Step 1:** Write `orderLegs.test.js`: a BAG with comboLegs `[{conId:1, ratio:1, action:'BUY'},{conId:2, ratio:1, action:'SELL'}]`, map `1→'20270108|7460|C'`, `2→'20270108|7625|C'` → `[{key:'20270108|7460|C', qty:1},{key:'20270108|7625|C', qty:-1}]`; unknown conId → `null`; single OPT contract → one leg; `orderLegsSigned(…, 'SELL')` flips both.
- [ ] **Step 2:** Run `cd client && npx vitest run src/__tests__/orderLegs.test.js` → FAIL (module missing).
- [ ] **Step 3:** Implement `bridge/orderLegs.js`. In `index.js` resolve unknown conIds with `reqContractDetails` (reuse the conId cache `liveContracts` reversed; cache misses fill async and re-call `book.setOrder`), store `orderRaw`, pass the new fields to `book.setOrder`.
- [ ] **Step 4:** Run the test → PASS; `node --check bridge/index.js`.
- [ ] **Step 5:** Commit `bridge: live book orders carry legs, client id, account`.

### Task 2: Stage kinds `roll` and `target`

**Files:**
- Modify: `bridge/stageOrder.js` (`buildStage`)
- Modify: `bridge/index.js` (`/api/stage-order` passes `kind`, checks held legs for `target` from the live book positions of `account`)
- Test: `client/src/__tests__/stageKinds.test.js`

**Interfaces:**
- Consumes: Task 1 live book positions.
- Produces: `buildStage({ kind: 'entry'|'roll'|'target', … })`. `entry` = today's behaviour (default). `roll`: 2–4 legs, legs may have two expiries, no targets, `entryTif` forced `DAY`, summary `ROLL <UND> <old exp>→<new exp> …`. `target`: legs = the held position's closing legs (signed as the closing trade), `price` > 0, `tif` `GTC`, no parent/children split — returns `{ parent }` with `children: []`.
- Produces: `heldCheck(legs, positions, account, lots) -> null | 'error text'` exported from `bridge/stageOrder.js`.

- [ ] **Step 1:** Tests: roll with 4 legs on `20270108`/`20270115`, net 4.50 credit → parent SELL @ 4.50 DAY, `transmit:false`, 4 combo legs; roll with 8 legs → error `TWS combos take up to 4 legs — roll each side, or key it by hand`; roll at 0 → error `Even roll — set a limit of at least one tick`; target on SPX credit spread at 36.55 → BUY @ 36.55 GTC (36.55 already on the 0.05 grid; 36.57 → 36.55); `heldCheck` with 1 held and lots 2 → `Only 1 held on these legs in <account>`; same legs held in another account only → error.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement in `buildStage` and the route.
- [ ] **Step 4:** Run → PASS; existing `stageEntryTif.test.js` and `exitPlanCard.test.jsx` still pass.
- [ ] **Step 5:** Commit `bridge: stage a roll combo and a stand-alone GTC target`.

### Task 3: Ticket ↔ order matching

**Files:**
- Create: `client/src/engine/orderMatch.js`
- Test: `client/src/__tests__/orderMatch.test.js`

**Interfaces:**
- Consumes: live book `orders` (Task 1 fields) and `positions`.
- Produces: `targetStatus(ticket, { orders, positions, clientId }) -> { status: 'none'|'staged'|'working'|'wrong-size'|'wrong-price'|'legs-not-held', order|null, fix: null|{ kind:'cancel' }|{ kind:'amend', field:'totalQuantity'|'lmtPrice', to:number }, mine: boolean }`
  - `ticket = { ref, account, underlying, legs:[{key, qty}], qtyOpen, isCredit, targetPrice, tick }`
  - A closing order for the ticket = same account, legs equal to the ticket's legs negated (per lot), not done.
  - `mine` = `order.clientId === clientId`; `fix` is null when not mine.
- Produces: `strayOrders(tickets, { orders, positions, clientId }) -> [{ order, fix:{kind:'cancel'} }]` — working orders whose filled result would only reduce legs with zero position in that account.
- Produces: `orderRefFor(ticketRef, underlying, strikes:number[], expiry:'YYYYMMDD') -> string` (Global Constraints format).

- [ ] **Step 1:** Tests: (a) roll case — old target BUY 1 on `20270108` 7460/7625, ticket on `20270115` same strikes → ticket `none`, stray = old order with cancel; (b) working target qty 2, qtyOpen 1 → `wrong-size`, amend `totalQuantity` 1; (c) limit 36.40 vs planned 36.55, tick 0.05 → `wrong-price`, amend to 36.55; within one tick → `working`; (d) order clientId 0 → status reported, `fix` null; (e) same legs in two accounts → only the ticket's account matches; (f) `orderRefFor(83,'SPX',[7460,7625],'20270115')` → `SB T83 SPX 7460/7625 0115`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `engine: match TWS orders to tickets, find strays`.

### Task 4: Cancel and amend routes with server-side guardrails

**Files:**
- Create: `bridge/orderEdit.js`
- Modify: `bridge/index.js` (add `POST /api/cancel-order`, `POST /api/amend-order`)
- Test: `client/src/__tests__/orderEdit.test.js`

**Interfaces:**
- Consumes: Task 1 `orderRaw`, live book positions; `comboTick`, `roundToTick`.
- Produces: `amendCheck({ order, raw, positions, change:{ lmtPrice?, totalQuantity? }, clientId }) -> { ok:true, transmit:boolean, next:{…order} } | { error }`
  - not mine → `This order was placed outside the app — change it in TWS`
  - no raw → `TWS hasn't re-sent this order yet — try again in a few seconds`
  - closing order on legs not held → `These legs are no longer held — cancel only`
  - qty > held → `Only <n> held — size capped at <n>`
  - price outside closing bounds or off grid → specific message
  - opening order (fill would add to position) → `ok`, `transmit:false`; working closing → `transmit:true`; staged (not sent) → `transmit:false`.
- Produces routes: `POST /api/cancel-order {orderId, account}` → `{ ok, status }` after `Cancelled`/`ApiCancelled` (5 s) or `{ error }`; `POST /api/amend-order {orderId, account, lmtPrice?, totalQuantity?}` → `{ ok, transmitted, order }` after `openOrder` reports the new values (5 s).

- [ ] **Step 1:** Tests for each `amendCheck` branch above with SPX credit spread fixtures (credit 73.10, 0.05 grid).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement `orderEdit.js` and the routes (`ib.cancelOrder(id)`; amend = `ib.placeOrder(id, raw.contract, { ...raw.order, ...change, transmit })`).
- [ ] **Step 4:** Run → PASS; `node --check bridge/index.js`.
- [ ] **Step 5:** Commit `bridge: cancel and amend working orders, guardrails checked here too`.

### Task 5: `OrderActions` component and confirm sheet

**Files:**
- Create: `client/src/components/OrderActions.jsx`
- Test: `client/src/__tests__/orderActions.test.jsx`

**Interfaces:**
- Consumes: `targetStatus`, `strayOrders` (Task 3); routes (Task 4); `api.updateTicketNotes(rowIndex, notes)`.
- Produces: `<OrderActions ticket={…} notes={string} rowIndex={number} account={{ id, paper:boolean }} />` — status pill (`none` grey, `staged` blue "staged — transmit in TWS", `working` green, `wrong-size`/`wrong-price` amber, `legs-not-held` red), Amend / Cancel buttons when `fix` and `mine`; "placed outside the app — change it in TWS" otherwise. Confirm sheet: order before → after, account id with PAPER or LIVE in large type, Confirm / Back. On success appends the Notes line (Global Constraints) and shows the bridge's status.
- Produces: `<StrayOrders tickets={…} />` for the Open tab header (same pill + Cancel).

- [ ] **Step 1:** Tests with a fake fetch: wrong-price → Amend → sheet shows `36.40 → 36.55` and `PAPER` → Confirm posts `/api/amend-order {orderId, account, lmtPrice:36.55}` and calls `updateTicketNotes` with the old notes + `TWS order 41 amended lmtPrice 36.40 → 36.55 …`; Back sends nothing; legs-not-held shows Cancel and no Amend; clientId 0 shows no buttons.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `app: order status, cancel and amend on confirm`.

### Task 6: Roll tab stages the roll; logging a roll offers the new target

**Files:**
- Modify: `client/src/components/RollOrderPanel.jsx` (Stage button beside Copy ~line 170)
- Modify: `client/src/components/OrderTicket.jsx` (after the roll's `api.logDecision` ~line 545: keep the new row index, show "Stage the new target")
- Modify: `client/src/components/EnginePanel.jsx` (`stageInfo.ref` ~1938 → `orderRefFor`)
- Modify: `CLAUDE.md` (hard rule, Global Constraints wording)
- Test: `client/src/__tests__/rollStage.test.jsx`

**Interfaces:**
- Consumes: `buildStage` kinds (Task 2) via `/api/stage-order`; `strayOrders`/`OrderActions` (Task 5); `orderRefFor` (Task 3); exit rule target from `review45` metrics (`target$`, `ncd`, `isCredit`) as `CheckupCard` computes `targetPx`.
- Produces: in the Roll order panel, "Stage roll in TWS" posts `{ kind:'roll', underlying, legs: order.legs mapped to {strike,right,qty,expiry}, lots, side, entry:|limit|, account, orderRef }`; above it, any working orders on the old legs listed with `OrderActions` Cancel. After a logged roll: "Stage the new target · BUY <lots> @ <target> GTC" posts `{ kind:'target', … }` with the new ticket's ref.

- [ ] **Step 1:** Tests: panel with SPX roll legs and limit 4.50 → Stage posts kind `roll`, side `credit`, entry 4.50, 4 legs with both expiries; staged response shows `staged — transmit it in TWS`; an old working target on `20270108` legs is listed with Cancel; after logging, the target button posts kind `target`, `tif` `GTC`, price from the new basis.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; replace the `CLAUDE.md` rule.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `app: stage the roll from the Roll tab, offer the new target after logging`.

### Task 7: Status on the card and board; full verification

**Files:**
- Modify: `client/src/components/Checkup45.jsx` (`CheckupCard`: `<OrderActions>` under the next step; the card redesign branch moves it into the Orders tab)
- Modify: `client/src/components/PositionBoard.jsx` (status pill on 45DTE rows; `<StrayOrders>` in the Open tab head)
- Test: extend `client/src/__tests__/orderActions.test.jsx`

- [ ] **Step 1:** Test: board with a ticket whose old target is stray shows the red pill in the head and the ticket row reads `no target in TWS`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `cd client && npx vitest run` (all pass) and `npx vite build` (clean); `node --check bridge/*.js`.
- [ ] **Step 5:** Commit `app: TWS target status on the check-up card and Open board`.
- [ ] **Step 6:** Paper check with Vasa (listed in the spec): a staged-not-sent order's status, and an amend of a transmitted target on IBKR paper.

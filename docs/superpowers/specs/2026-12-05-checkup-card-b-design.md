# 45DTE check-up card, direction B — design (5 Dec 2026, approved by Vasa)

Branch `roll-card-clarity` (PR 2 of 2; orders are PR 1, `roll-orders`). Mock-up: `checkup-card-options.html` (B), sent in session `01CVjbu5wWxxVygq5m`.

## Why
The card is right but hard to read: two plan numbers (today −$1,474, at close −$10), two stop/target pairs (position and ticket), three day counts (4 of 22, 18d, 39 days left), the roll dated 2 Dec and 3 Dec, the strike strip and payoff twice, and the roll's money (−$1,703 banked vs the 4.50 roll credit) not shown as one ledger — Vasa read it as −$2,150 + $450.

## Approaches
- A — story and ledger, one column. Not chosen.
- **B — summary bar and tabs. Chosen.**
- Keep the card, trim duplicates. Rejected: leaves the roll money unexplained.

## The design (B)
- **Header:** verdict pill · title (underlying, strikes, structure, contracts, expiry) · one-line reason under the title (e.g. "7460C at 38Δ is tested (30Δ+) · 41 days left · roll out for a credit") · the primary action button (Open roll / Close / Check-up).
- **Four KPI tiles:** Position (with pace) · This spread (entry → mark) · Banked in roll(s) (old expiry, entry → close) — shown only on a roll chain; otherwise Max profit · Manage by (date, calendar days left, cushion pts).
- **Tabs** (remembered per browser): 
  - **Story** — money in and out as steps (each ticket's open, each roll's close with its realised P&L and the roll net, today's worth), the totals line (credit taken · cost to close · position), then "what moved it" (price, time, IV, not explained) as rows. Plain ticket: open → today.
  - **Risk** — one stop→target meter for the position with today's plan tick; cushion (pts, Δ, σ); events before the manage date; IV since entry; trend; the check-up's warnings and steps; rule line.
  - **Payoff** — the existing payoff chart and strike strip, once; the plan chart (P&L since open vs plan).
  - **Orders · n to fix** — the TWS orders for this ticket from PR 1 (status, Amend, Cancel). Until PR 1 is merged the tab shows working orders read-only.
- **One of each:** stop/target = the position's (ticket's own in Payoff, small); plan = today's; days = calendar days; dates in New York time.
- **Roll tab fixes:** the raw unrounded label above the strike strip (e.g. 626.280029296875) rounded; "Legs — old → new (0 moved)" reads "strikes unchanged · expiry moves" (or "n strikes move").

## Constraints
- Same data as today: `review45` metrics, `rollChain`, check-up attribution. No engine change.
- Vision and Solid both; narrow screens stack the tiles 2×2.
- No bridge or DB change.

## Left to the builder
Exact tile wording for non-roll tickets, tab styling per surface, test ids.

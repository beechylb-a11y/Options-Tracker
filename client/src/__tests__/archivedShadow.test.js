/* An archived account is out of the verdict analytics too (16 Dec 2026).
   The tracker, the engine history and /api/stats already drop it; the shadow verdicts and
   the hold shadows were the last place it still counted in All accounts. Asking for that
   account by name still returns its rows — archived means kept, not deleted.

   The clause lives in server/accountStatus.js, not server/db.js, because db.js imports
   `pg` and the client suite runs without it. */
import { describe, it, expect } from 'vitest';
import { excludeAccountsClause, archivedIds } from '../../../server/accountStatus.js';

describe('leaving archived accounts out of a list query', () => {
  it('keeps a row with no account, and takes the ids as one parameter', () => {
    const args = [];
    const sql = excludeAccountsClause(args, ['old-1', 'old-2']);
    expect(sql).toBe('(account is null or account <> all($1::text[]))');
    expect(args).toEqual([['old-1', 'old-2']]);
  });

  it('numbers its parameter after the ones already there', () => {
    const args = ['2026-12-16'];
    expect(excludeAccountsClause(args, ['old-1'])).toBe('(account is null or account <> all($2::text[]))');
    expect(args).toEqual(['2026-12-16', ['old-1']]);
  });

  it('adds nothing when no account is archived', () => {
    const args = [];
    expect(excludeAccountsClause(args, [])).toBe('');
    expect(excludeAccountsClause(args, undefined)).toBe('');
    expect(excludeAccountsClause(args, [null, ''])).toBe('');
    expect(args).toEqual([]);
  });

  it('takes its ids from the accounts, archived only — hidden and paper still count', () => {
    const accounts = [
      { id: 'live-1' }, { id: 'hid-1', status: 'hidden' },
      { id: 'old-1', status: 'archived' }, { id: 'papertrade-1' },
    ];
    expect([...archivedIds(accounts)]).toEqual(['old-1']);
  });
});

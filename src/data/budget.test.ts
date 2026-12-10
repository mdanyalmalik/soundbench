import { describe, expect, it } from 'vitest';
import { BudgetLedger, STALE_RESERVATION_MS } from './budget';

const mk = (limits = { guest: 2, global: 3, presenter: 1 }) => {
  let t = 0;
  let n = 0;
  const clock = { advance: (ms: number) => (t += ms) };
  const ledger = new BudgetLedger({ rows: [] }, limits, () => t, () => `id${++n}`);
  return { ledger, clock };
};

describe('BudgetLedger', () => {
  it('reserves, finalizes and dedups by idempotency key', () => {
    const { ledger } = mk();
    const r = ledger.reserve('u1', 'k1', false);
    expect(r.status).toBe('reserved');
    expect(ledger.reserve('u1', 'k1', false).status).toBe('in_flight');
    ledger.finalize((r as { ledgerId: string }).ledgerId, { ok: 1 });
    expect(ledger.reserve('u1', 'k1', false)).toEqual({ status: 'duplicate', result: { ok: 1 } });
    expect(ledger.remaining('u1').guest_remaining).toBe(1); // charged once
  });

  it('releases on failure and allows retry with the same key', () => {
    const { ledger } = mk();
    const r = ledger.reserve('u1', 'k1', false) as { ledgerId: string };
    ledger.release(r.ledgerId);
    expect(ledger.remaining('u1').guest_remaining).toBe(2);
    expect(ledger.reserve('u1', 'k1', false).status).toBe('reserved');
  });

  it('enforces per-guest then global limits', () => {
    const { ledger } = mk();
    for (const k of ['a', 'b']) ledger.finalize((ledger.reserve('u1', k, false) as { ledgerId: string }).ledgerId, k);
    expect(ledger.reserve('u1', 'c', false)).toEqual({ status: 'exhausted', pool: 'guest' });
    ledger.finalize((ledger.reserve('u2', 'a', false) as { ledgerId: string }).ledgerId, 1);
    expect(ledger.reserve('u3', 'a', false)).toEqual({ status: 'exhausted', pool: 'global' });
  });

  it('presenter pool is separate from guest/global', () => {
    const { ledger } = mk({ guest: 0, global: 0, presenter: 1 });
    expect(ledger.reserve('u1', 'a', false).status).toBe('exhausted');
    const r = ledger.reserve('u1', 'b', true) as { ledgerId: string };
    ledger.finalize(r.ledgerId, 1);
    expect(ledger.reserve('u1', 'c', true)).toEqual({ status: 'exhausted', pool: 'presenter' });
  });

  it('stale reservations stop counting and can be retried', () => {
    const { ledger, clock } = mk({ guest: 1, global: 10, presenter: 0 });
    ledger.reserve('u1', 'a', false);
    expect(ledger.reserve('u1', 'b', false).status).toBe('exhausted');
    clock.advance(STALE_RESERVATION_MS + 1);
    expect(ledger.reserve('u1', 'a', false).status).toBe('reserved');
  });
});

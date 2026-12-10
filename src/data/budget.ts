// In-memory mirror of the SQL budget/idempotency semantics in
// supabase/migrations/*_budget.sql (reserve_generation / finalize / release).
// Used by the local data provider so budget behavior is identical without a backend.

export type BudgetLimits = { guest: number; global: number; presenter: number };
export type Pool = 'guest' | 'presenter';
export type LedgerRow = {
  id: string;
  owner: string;
  key: string;
  pool: Pool;
  status: 'reserved' | 'finalized' | 'released';
  result: unknown;
  reserved_at: number;
};
export type LedgerState = { rows: LedgerRow[] };

export type ReserveResult<T = unknown> =
  | { status: 'reserved'; ledgerId: string }
  | { status: 'duplicate'; result: T }
  | { status: 'in_flight' }
  | { status: 'exhausted'; pool: 'guest' | 'global' | 'presenter' };

/** Reservations older than this are treated as abandoned (crashed call) and free their credit. */
export const STALE_RESERVATION_MS = 120_000;

export class BudgetLedger {
  constructor(
    public state: LedgerState,
    public limits: BudgetLimits,
    private now: () => number = Date.now,
    private newId: () => string = () => crypto.randomUUID(),
  ) {}

  private live(r: LedgerRow) {
    return r.status === 'finalized' || (r.status === 'reserved' && this.now() - r.reserved_at < STALE_RESERVATION_MS);
  }

  private used(pool: Pool, owner?: string) {
    return this.state.rows.filter((r) => r.pool === pool && (!owner || r.owner === owner) && this.live(r)).length;
  }

  remaining(owner: string) {
    return {
      guest_remaining: Math.max(0, this.limits.guest - this.used('guest', owner)),
      guest_limit: this.limits.guest,
      global_remaining: Math.max(0, this.limits.global - this.used('guest')),
      presenter_remaining: Math.max(0, this.limits.presenter - this.used('presenter')),
    };
  }

  reserve<T>(owner: string, key: string, presenter: boolean): ReserveResult<T> {
    const existing = this.state.rows.find((r) => r.owner === owner && r.key === key);
    if (existing?.status === 'finalized') return { status: 'duplicate', result: existing.result as T };
    if (existing && this.live(existing)) return { status: 'in_flight' };
    const pool: Pool = presenter ? 'presenter' : 'guest';
    if (pool === 'presenter') {
      if (this.used('presenter') >= this.limits.presenter) return { status: 'exhausted', pool: 'presenter' };
    } else {
      if (this.used('guest', owner) >= this.limits.guest) return { status: 'exhausted', pool: 'guest' };
      if (this.used('guest') >= this.limits.global) return { status: 'exhausted', pool: 'global' };
    }
    if (existing) {
      Object.assign(existing, { status: 'reserved', pool, reserved_at: this.now(), result: null });
      return { status: 'reserved', ledgerId: existing.id };
    }
    const row: LedgerRow = { id: this.newId(), owner, key, pool, status: 'reserved', result: null, reserved_at: this.now() };
    this.state.rows.push(row);
    return { status: 'reserved', ledgerId: row.id };
  }

  finalize(ledgerId: string, result: unknown) {
    const row = this.state.rows.find((r) => r.id === ledgerId);
    if (!row || row.status !== 'reserved') throw new Error('reservation not active');
    row.status = 'finalized';
    row.result = result;
  }

  release(ledgerId: string) {
    const row = this.state.rows.find((r) => r.id === ledgerId);
    if (row && row.status === 'reserved') row.status = 'released';
  }
}

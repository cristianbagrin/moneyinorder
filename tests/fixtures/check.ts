import { expect } from 'vitest'
import { balances, wealthSeries } from '../../src/lib/accounts'
import { assignedAhead, buildIndex, daily, expectedTotal, monthView } from '../../src/lib/budget'
import { addMonths, monthOf } from '../../src/lib/dates'
import { hasNews, merge } from '../../src/lib/merge'
import { forecast, suggestions } from '../../src/lib/plan'
import { COLLECTIONS, live, RTA, type DB, type ID, type Rec } from '../../src/lib/types'

// The rules the money must follow, shared by the stress test and the chaos test.

export const TODAY = '2026-10-22'
export const CUR = monthOf(TODAY)
export const MONTHS = [addMonths(CUR, -3), addMonths(CUR, -2), addMonths(CUR, -1), CUR, addMonths(CUR, 1), addMonths(CUR, 2)]

/** The live records, without the bookkeeping that changes with every write. */
export function content(db: DB): Record<string, Record<ID, Record<string, unknown>>> {
  const out: Record<string, Record<ID, Record<string, unknown>>> = {}
  for (const name of COLLECTIONS) {
    const coll: Record<ID, Record<string, unknown>> = {}
    for (const r of Object.values(db[name]) as Rec[]) {
      if (r.d) continue
      const { u: _u, f: _f, d: _d, ...rest } = r
      coll[r.id] = rest
    }
    out[name] = coll
  }
  return out
}

/** The rules every budget must keep, whatever happened to it. */
export function check(db: DB, label: string) {
  const ix = buildIndex(db)
  const views = MONTHS.map((m) => monthView(ix, m, CUR))
  for (const v of views) {
    for (const n of [v.readyToAssign, v.income, v.inflow, v.spent, v.saved, v.assigned, v.available, v.need]) {
      expect(Number.isInteger(n), `${label}: ${v.month} has a figure that isn't whole minor units: ${n}`).toBe(true)
    }
    for (const c of v.cats) {
      for (const n of [c.carry, c.assigned, c.activity, c.available, c.need, c.goal]) {
        expect(Number.isInteger(n), `${label}: ${c.cat.name} in ${v.month}: ${n}`).toBe(true)
      }
      expect(c.available, `${label}: ${c.cat.name} available`).toBe(c.carry + c.assigned + c.activity)
    }
    // Every category with money or spending shows up somewhere in the plan.
    const shown = v.groups.reduce((s, g) => s + g.cats.length, 0)
    expect(shown, `${label}: categories lost from the groups in ${v.month}`).toBe(v.cats.length)
  }
  // One pool of money: what came in and went out so far is exactly what's ready to assign, what the
  // categories hold, and what is already given to coming months.
  const now = views[MONTHS.indexOf(CUR)]
  let txnTotal = 0
  for (const t of live(db.txns)) if (monthOf(t.date) <= CUR) txnTotal += t.base
  const held = now.cats.reduce((s, c) => s + c.available, 0)
  expect(txnTotal, `${label}: the money doesn't add up`).toBe(now.readyToAssign + held + assignedAhead(ix, CUR))
  expect(expectedTotal(ix)).toBe(live(db.txns).reduce((s, t) => s + t.base, 0))
  // Nothing dangles: every transaction and every amount assigned belongs to a category the index knows.
  for (const t of live(db.txns)) if (t.cat !== RTA) expect(ix.catById.has(t.cat), `${label}: txn ${t.id} in a missing category`).toBe(true)
  for (const a of live(db.assigns)) if (a.amt) expect(ix.catById.has(a.cat), `${label}: money in a missing category`).toBe(true)
  // Merging a budget with itself changes nothing.
  expect(hasNews(db, db)).toBe(false)
  expect(merge(db, db)).toEqual(db)
  // The heavier screens run without throwing and without NaN.
  const fc = forecast(ix, CUR)
  for (const m of fc.months) expect(Number.isFinite(m.left) && Number.isFinite(m.need), `${label}: forecast`).toBe(true)
  for (const s of suggestions(ix, CUR, CUR)) expect(Number.isFinite(s.want), `${label}: suggestion`).toBe(true)
  const d = daily(ix, now, TODAY)
  if (d) expect(Number.isFinite(d.leftToday) && Number.isFinite(d.allowance), `${label}: daily`).toBe(true)
  for (const b of balances(ix)) expect(Number.isFinite(b.bal) && Number.isFinite(b.base), `${label}: balance`).toBe(true)
  for (const p of wealthSeries(ix, MONTHS, TODAY)) expect(Number.isFinite(p.total), `${label}: wealth`).toBe(true)
}

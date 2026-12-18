import { expect, it } from 'vitest'
import { edit, merge, mergeRec } from '../src/lib/merge'
import { emptyDB, type Txn } from '../src/lib/types'

// Amount, currency and base amount belong together: two edits of one entry stamped the same millisecond on two
// devices must resolve to one of the two writes, never one's amount with the other's currency.
it('a tie on amount, currency and base takes one write for all three', () => {
  const base = edit(undefined, { id: 't', u: 0, date: '2026-12-01', cat: 'c', amt: -5, cur: 'TWD', base: -5 } as Txn, 1000)!
  const a = edit(base, { ...base, amt: -9, cur: 'TWD', base: -9 }, 2000)!
  const c = edit(base, { ...base, amt: -1, cur: 'USD', base: -32 }, 2000)!
  const m = mergeRec(a, c)
  expect(mergeRec(c, a)).toEqual(m)
  expect([
    [-9, 'TWD', -9],
    [-1, 'USD', -32],
  ]).toContainEqual([m.amt, m.cur, m.base])
  expect(mergeRec(m, a)).toEqual(m)
  expect(mergeRec(m, c)).toEqual(m)
  const da = emptyDB()
  da.txns.t = a
  const dc = emptyDB()
  dc.txns.t = c
  expect(merge(da, dc).txns.t).toEqual(merge(dc, da).txns.t)
})

it('a newer note on the other side still merges in beside the tied group', () => {
  const base = edit(undefined, { id: 't', u: 0, date: '2026-12-01', cat: 'c', amt: -5, cur: 'TWD', base: -5 } as Txn, 1000)!
  const a = edit(base, { ...base, amt: -9, cur: 'TWD', base: -9 }, 2000)!
  const c = edit(edit(base, { ...base, amt: -1, cur: 'USD', base: -32 }, 2000)!, { ...base, amt: -1, cur: 'USD', base: -32, note: 'x' }, 3000)!
  const m = mergeRec(a, c)
  expect(m.note).toBe('x')
  expect([
    [-9, 'TWD', -9],
    [-1, 'USD', -32],
  ]).toContainEqual([m.amt, m.cur, m.base])
})

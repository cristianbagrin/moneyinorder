import { expect, it } from 'vitest'
import { edit, merge, repair } from '../src/lib/merge'
import { emptyDB, type DB, type Settings, type Txn } from '../src/lib/types'
import { DEFAULT_SETTINGS } from '../src/lib/budget'

// An entry still in the budget's old currency is converted by every device on its own (repair), stamped just after
// its amount was written: so each device writes the same, and a newer amount from another device still wins. It
// was stamped just after the entry's last write of any field: an old amount with a newer note then beat a newer
// amount written elsewhere, on the device that converted it (and on the server, once that device uploaded it).
// (Found by the chaos test: seed 1101 at 400 steps.)

function db(t: Txn): DB {
  const d = emptyDB()
  d.meta.settings = { id: 'settings', u: 1, ...DEFAULT_SETTINGS, base: 'USD', rates: { TWD: 0.03125 } } as Settings
  d.txns[t.id] = t
  return d
}

it('a converted amount never beats a newer amount written elsewhere', () => {
  const T1 = 1_000_000
  const first = edit(undefined, { id: 't', u: 0, date: '2026-08-24', cat: 'c', amt: -165400, cur: 'TWD', base: -165400, bc: 'TWD' } as Txn, T1)!
  // here: an older amount, still in the old budget currency, with a newer note
  const here = edit(first, { ...first, note: 'gift' }, T1 + 3000)!
  // elsewhere: the amount changed (after the change of budget currency), before that note
  const there = edit(first, { ...first, amt: -20800, base: -650, bc: 'USD' }, T1 + 2000)!
  const fixed = repair(db(here)).txns.t
  expect(fixed).toMatchObject({ amt: -165400, base: -5169, bc: 'USD', note: 'gift' })
  for (const m of [merge(repair(db(here)), db(there)), merge(db(there), repair(db(here))), repair(merge(db(here), db(there)))]) {
    expect(m.txns.t).toMatchObject({ amt: -20800, base: -650, bc: 'USD', note: 'gift' })
  }
  // converting on two devices writes the same record
  expect(repair(db(here)).txns.t).toEqual(repair(db(structuredClone(here))).txns.t)
})

import { beforeEach, expect, it, vi } from 'vitest'
import { buildIndex, monthView, settingsOf } from '../src/lib/budget'
import { edit, merge, repair } from '../src/lib/merge'
import * as S from '../src/lib/store'
import { emptyDB, live, RTA, type Category, type DB } from '../src/lib/types'

// A change of budget currency on one device while another hasn't seen it yet (offline, or not synced):
// what the other device writes meanwhile is in the old currency, and must end up converted on every device.

const OCT = '2026-10'
const USD = 32 // NT$ per US$

function cat(db: DB, name: string): Category {
  return Object.values(db.cats).find((c) => c.name === name)!
}

let shared: DB

beforeEach(() => {
  S.replaceDB(emptyDB())
  S.updateSettings({ base: 'TWD', rates: { EUR: 36, USD, JPY: 0.2 }, extraCurrencies: ['USD'], savingsTarget: 0.2 })
  S.seedCategories()
  S.addTxn({ date: '2026-10-01', cat: RTA, amt: 6400000, cur: 'TWD', note: 'salary' })
  S.setAssigned(OCT, cat(S.getDB(), 'Living').id, 320000)
  S.clearUndo()
  shared = S.getDB()
})

function device(edits: () => void, from: DB = shared): DB {
  S.replaceDB(from)
  edits()
  return S.getDB()
}

/** Both devices sync: each merges the other's records and repairs. */
function sync(a: DB, b: DB): DB {
  const ab = repair(merge(a, b))
  const ba = repair(merge(b, a))
  expect(ab).toEqual(ba)
  expect(repair(ab)).toBe(ab)
  expect(repair(merge(ab, a))).toEqual(ab)
  expect(repair(merge(ab, b))).toEqual(ab)
  return ab
}

function txnBy(db: DB, note: string) {
  return live(db.txns).find((t) => t.note === note)!
}

it('an entry and an assignment made offline in the old currency are converted after the sync', () => {
  const rent = cat(shared, 'Home')
  const groceries = cat(shared, 'Living')
  const phone = device(() => {
    S.addTxn({ date: '2026-10-05', cat: groceries.id, amt: -320000, cur: 'TWD', note: 'market' })
    S.setAssigned(OCT, rent.id, 1600000)
    S.saveCategory({ ...S.getDB().cats[rent.id], target: { kind: 'monthly', amount: 1600000 } })
  })
  const laptop = device(() => expect(S.changeBase('USD')).toBe(true))
  const m = sync(phone, laptop)
  expect(settingsOf(m).base).toBe('USD')
  expect(txnBy(m, 'market')).toMatchObject({ amt: -320000, cur: 'TWD', base: -10000, bc: 'USD' })
  expect(txnBy(m, 'salary')).toMatchObject({ base: 200000, bc: 'USD' })
  expect(m.assigns[`${OCT}|${rent.id}`]).toMatchObject({ amt: 50000, bc: 'USD' })
  expect(m.assigns[`${OCT}|${groceries.id}`]).toMatchObject({ amt: 10000, bc: 'USD' })
  expect(m.cats[rent.id].target).toMatchObject({ amount: 50000, bc: 'USD' })
  // The plan reads right: groceries spent what was given, rent holds a month's rent.
  const v = monthView(buildIndex(m), OCT, OCT)
  expect(v.byId.get(groceries.id)?.available).toBe(0)
  expect(v.byId.get(rent.id)?.available).toBe(50000)
  expect(v.readyToAssign).toBe(200000 - 10000 - 50000)
  // The same through the store, on each device: what arrives is repaired as it lands.
  S.replaceDB(merge(phone, laptop))
  expect(S.getDB()).toEqual(m)
  S.replaceDB(merge(laptop, phone))
  expect(S.getDB()).toEqual(m)
})

it('an edit that wins over the conversion is converted too', () => {
  const salary = txnBy(shared, 'salary')
  const laptop = device(() => S.changeBase('USD'))
  // later, on the phone that hasn't seen the change: the salary was bigger
  const phone = device(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    S.updateTxn(salary.id, { amt: 9600000 })
    vi.restoreAllMocks()
  })
  const m = sync(phone, laptop)
  expect(m.txns[salary.id]).toMatchObject({ amt: 9600000, cur: 'TWD', base: 300000, bc: 'USD' })
})

it('an entry made offline in the new currency counts as exactly its amount', () => {
  const phone = device(() => S.addTxn({ date: '2026-10-06', cat: cat(shared, 'Living').id, amt: -1234, cur: 'USD', note: 'usd' }))
  const laptop = device(() => S.changeBase('USD'))
  expect(txnBy(phone, 'usd').base).toBe(-1234 * USD)
  expect(txnBy(sync(phone, laptop), 'usd')).toMatchObject({ base: -1234, bc: 'USD' })
})

it('two devices changing the currency in the same millisecond end in one of them, with its own rates', () => {
  const a = device(() => S.changeBase('USD'))
  const b0 = device(() => S.changeBase('JPY'))
  // the same write stamped as a's: the settings tie
  const u = a.meta.settings!.u
  const b = { ...b0, meta: { ...b0.meta, settings: edit(shared.meta.settings, b0.meta.settings!, u)!, rates: edit(shared.meta.rates, b0.meta.rates!, u)! } }
  const m = sync(a, b)
  const s = m.meta.settings!
  expect([a.meta.settings, b.meta.settings].map((x) => [x!.base, x!.rates])).toContainEqual([s.base, s.rates])
  const st = settingsOf(m)
  // everything is in the winner's currency
  for (const t of live(m.txns)) expect(t.bc).toBe(st.base)
  for (const x of live(m.assigns)) expect(x.bc).toBe(st.base)
})

it('leaves records from before tags alone, and a note edit does not tag or restamp them', () => {
  const legacy = structuredClone(shared)
  for (const t of Object.values(legacy.txns)) delete t.bc
  for (const x of Object.values(legacy.assigns)) delete x.bc
  expect(repair(legacy)).toBe(legacy)
  const salary = txnBy(legacy, 'salary')
  const edited = device(() => S.updateTxn(salary.id, { note: 'pay' }), legacy)
  expect(edited.txns[salary.id].bc).toBeUndefined()
  expect(edited.txns[salary.id].f?.amt ?? edited.txns[salary.id].f?._).toBe(salary.u)
  // an amount edit does tag it
  const more = device(() => S.updateTxn(salary.id, { amt: 7000000 }), legacy)
  expect(more.txns[salary.id]).toMatchObject({ base: 7000000, bc: 'TWD' })
})

it('a rate that arrives later converts what was waiting for it', () => {
  const phone = device(() => S.addTxn({ date: '2026-10-05', cat: cat(shared, 'Living').id, amt: -320000, cur: 'TWD', note: 'market' }))
  const laptop = device(() => S.changeBase('USD'))
  // the merged rates have no TWD (say an older app wrote them): the entry waits, tagged with TWD
  const m = merge(phone, laptop)
  const bare = { ...m, meta: { ...m.meta, rates: { ...m.meta.rates!, table: { ...m.meta.rates!.table, rates: { EUR: 1.1 } } } } }
  const waiting = repair(bare)
  expect(txnBy(waiting, 'market')).toMatchObject({ base: -320000, bc: 'TWD' })
  S.replaceDB(waiting)
  S.updateSettings({ rates: { EUR: 1.1, TWD: 1 / USD }, ratesAt: Date.now() })
  expect(txnBy(S.getDB(), 'market')).toMatchObject({ base: -10000, bc: 'USD' })
})

it('undoing a change of currency puts every amount and tag back', () => {
  const before = S.getDB()
  S.undoable('currency', () => S.changeBase('USD'))
  expect(txnBy(S.getDB(), 'salary').bc).toBe('USD')
  S.undo()
  const after = S.getDB()
  expect(settingsOf(after).base).toBe('TWD')
  for (const t of live(after.txns)) expect([t.base, t.bc]).toEqual([before.txns[t.id].base, 'TWD'])
  for (const a of live(after.assigns)) expect([a.amt, a.bc]).toEqual([before.assigns[a.id].amt, 'TWD'])
})

it('undoing an edit made before a change of currency puts back the amount, converted', () => {
  const salary = txnBy(shared, 'salary')
  S.undoable('edit', () => S.updateTxn(salary.id, { amt: 9600000 }))
  S.changeBase('USD')
  expect(S.getDB().txns[salary.id]).toMatchObject({ base: 300000, bc: 'USD' })
  S.undo()
  expect(S.getDB().txns[salary.id]).toMatchObject({ amt: 6400000, base: 200000, bc: 'USD' })
})

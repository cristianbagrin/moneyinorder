import { beforeEach, expect, it, vi } from 'vitest'
import { settingsOf } from '../src/lib/budget'
import { merge } from '../src/lib/merge'
import * as S from '../src/lib/store'
import { emptyDB, live, RTA } from '../src/lib/types'

// A change of budget currency on one device while another, not yet told, writes in the old one.
// (Found by the chaos test: seeds 2240 and 2206 at 400 steps.)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 9, 22, 12))
  S.replaceDB(emptyDB())
  S.updateSettings({ base: 'TWD', rates: { EUR: 36, USD: 32 }, extraCurrencies: ['USD'] })
  S.seedCategories()
  S.clearUndo()
})
const tick = () => vi.setSystemTime(Date.now() + 1000)

it('rates refreshed for the old budget currency still price the budget', () => {
  // The laptop switches the budget to USD and back (undo); the phone, still on USD, refreshes the rates after that.
  S.undoable('change base', () => S.changeBase('USD'))
  const onUsd = S.getDB()
  tick()
  S.undo()
  const laptop = S.getDB()
  tick()
  S.replaceDB(onUsd)
  S.updateSettings({ rates: { TWD: 0.03125, EUR: 1.125 }, ratesAt: Date.now() })
  const phone = S.getDB()
  for (const db of [merge(laptop, phone), merge(phone, laptop)]) {
    const st = settingsOf(db)
    expect(st.base).toBe('TWD')
    expect(st.rates).toEqual({ USD: 32, EUR: 36 })
  }
})

it('undoing a change of currency leaves an amount another device changed since as that device wrote it', () => {
  const food = live(S.getDB().cats).find((c) => c.name !== RTA)!.id
  const t = S.addTxn({ date: '2026-10-05', cat: food, amt: -7800, cur: 'USD' })
  expect(S.getDB().txns[t.id].base).toBe(-249600)
  const before = S.getDB()
  S.clearUndo()
  // the laptop switches to EUR...
  tick()
  S.undoable('change base', () => S.changeBase('EUR'))
  const laptop = S.getDB()
  // ...while the phone, still on TWD, halves the amount
  tick()
  S.replaceDB(before)
  S.updateTxn(t.id, { amt: -3850 })
  const phone = S.getDB()
  // the laptop hears of it, then undoes the switch
  tick()
  S.replaceDB(laptop)
  S.replaceDB(merge(S.getDB(), phone))
  tick()
  S.undo()
  const x = S.getDB().txns[t.id]
  expect(settingsOf(S.getDB()).base).toBe('TWD')
  expect(x.amt).toBe(-3850)
  // converted to euros and back meanwhile: to the cent
  expect(Math.abs(x.base - -123200)).toBeLessThanOrEqual(36)
  expect(x.bc).toBe('TWD')
})

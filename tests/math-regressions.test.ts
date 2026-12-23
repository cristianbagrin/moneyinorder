import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { balances } from '../src/lib/accounts'
import { monthView } from '../src/lib/budget'
import { calcPress } from '../src/lib/calc'
import { convert, evalAmount, groupTyped, parseAmount, tryConvert } from '../src/lib/money'
import * as S from '../src/lib/store'
import { regroup } from '../src/ui/kit'
import { emptyDB, live, RTA } from '../src/lib/types'

// Bugs found by the math audit, each kept here so it stays fixed.

const cats = () => Object.values(S.getDB().cats).filter((c) => !c.d)
const catNamed = (name: string) => cats().find((c) => c.name === name)!

beforeEach(() => {
  S.replaceDB(emptyDB())
  S.updateSettings({ base: 'TWD', extraCurrencies: ['EUR', 'USD'], ready: 1 })
  S.updateSettings({ rates: { EUR: 34.57, USD: 31.9 }, ratesAt: Date.now() })
  S.seedCategories()
})

describe('typed decimals', () => {
  it('a lone dot is the decimal point, however many digits follow', () => {
    expect(evalAmount('4.125', 'EUR')).toBe(413)
    expect(evalAmount('19.999', 'EUR')).toBe(2000)
    expect(evalAmount('0.555', 'EUR')).toBe(56)
    expect(evalAmount('1,234.567', 'EUR')).toBe(123457)
    expect(evalAmount('1,234.5678', 'EUR')).toBe(123457)
    expect(evalAmount('1234.567')).toBe(123457)
    expect(parseAmount('4.125')).toBe(413)
  })
  it('what the field shows reads back as what was typed', () => {
    for (const s of ['4.125', '1234.567', '0.555', '19.999', '1,234.5678']) {
      const shown = groupTyped(s)
      expect(shown).toMatch(/^[\d,]*(\.\d{0,2})?$/)
      expect(evalAmount(shown, 'EUR')).toBe(Math.trunc(Number(s.replace(/,/g, '')) * 100))
    }
    expect(groupTyped('1234.567')).toBe('1,234.56')
    expect(groupTyped('1000.')).toBe('1,000.')
    expect(groupTyped('1234.5', 0)).toBe('1,234')
  })
  it('European text is still read where it can only mean one thing', () => {
    expect(parseAmount('1.234,56')).toBe(123456)
    expect(parseAmount('1.234.567,8')).toBe(123456780)
    expect(parseAmount('1.234.567')).toBe(123456700)
    expect(parseAmount('1250,50')).toBe(125050)
    expect(parseAmount('12,5')).toBe(1250)
    expect(parseAmount('12,345')).toBe(1234500)
    expect(parseAmount('1,234,567.89')).toBe(123456789)
    expect(parseAmount('-0')).toBe(0)
    expect(evalAmount('1.234,56', 'TWD')).toBe(123500)
  })
  it('sums with three decimals add up as decimals', () => {
    expect(evalAmount('1.125+1.125', 'EUR')).toBe(226)
  })
})

describe('keypad backspace', () => {
  it('never joins two numbers by deleting the operator between them', () => {
    expect(calcPress('12.5+50', 5, 'back', 2)).toBeNull()
    expect(calcPress('1,200+300', 6, 'back', 2)).toBeNull()
    expect(calcPress('12.5+', 5, 'back', 2)).toEqual({ value: '12.5', caret: 4 })
    expect(calcPress('−5', 1, 'back', 2)).toEqual({ value: '5', caret: 0 })
    expect(calcPress('12.5+50', 7, 'back', 2)).toEqual({ value: '12.5+5', caret: 6 })
  })
})

describe('counting with an entry dated ahead', () => {
  it('rent logged for the 25th is not found money on the 17th, nor missing money on the 26th', () => {
    const rent = catNamed('Other')
    const bank = S.addAccount('Bank', 'TWD')
    S.recordCount({ date: '2026-12-01', bal: { [bank.id]: 10000000 }, rates: {}, diffTo: RTA })
    S.setAssigned('2026-12', rent.id, 2000000)
    S.addTxn({ date: '2026-12-25', cat: rent.id, amt: -2000000, cur: 'TWD' })
    const r = S.recordCount({ date: '2026-12-17', bal: { [bank.id]: 10000000 }, rates: {}, diffTo: RTA })
    expect(r.diff).toBe(0)
    expect(r.expected).toBe(10000000)
    const r2 = S.recordCount({ date: '2026-12-26', bal: { [bank.id]: 8000000 }, rates: {}, diffTo: RTA })
    expect(r2.diff).toBe(0)
    expect(monthView(S.getIndex(), '2026-12', '2026-12').readyToAssign).toBe(8000000)
  })
  it('a tracked account carried over is taken as of the count day too', () => {
    S.setTrackAccounts(true)
    const rent = catNamed('Other')
    const bank = S.addAccount('Bank', 'TWD')
    const wallet = S.addAccount('Wallet', 'TWD')
    S.recordCount({ date: '2026-12-01', bal: { [bank.id]: 5000000, [wallet.id]: 100000 }, rates: {}, diffTo: RTA })
    S.addTxn({ date: '2026-12-25', cat: rent.id, amt: -2000000, cur: 'TWD', acct: bank.id })
    const r = S.previewCount({ date: '2026-12-17', bal: { [wallet.id]: 100000 }, rates: {} })
    expect(r.full[bank.id]).toBe(5000000)
    expect(r.diff).toBe(0)
    expect(balances(S.getIndex(), '2026-12-17').find((b) => b.acct.id === bank.id)!.bal).toBe(5000000)
    expect(balances(S.getIndex()).find((b) => b.acct.id === bank.id)!.bal).toBe(3000000)
  })
  it('two counts on one day: the one written last is the previous count for exchange-rate drift', () => {
    const bank = S.addAccount('Bank', 'EUR')
    S.recordCount({ date: '2026-12-01', bal: { [bank.id]: 10000 }, rates: { EUR: 30 }, diffTo: RTA })
    S.recordCount({ date: '2026-12-01', bal: { [bank.id]: 20000 }, rates: { EUR: 30 }, diffTo: RTA })
    // stored in either order (as a sync may leave them): the time written decides, not the order kept
    for (const order of [1, -1]) {
      const db = S.getDB()
      const counts = Object.fromEntries(Object.entries(db.counts).sort(([, a], [, b]) => order * (a.u - b.u)))
      S.replaceDB({ ...db, counts })
      const r = S.previewCount({ date: '2026-12-10', bal: { [bank.id]: 20000 }, rates: { EUR: 31 } })
      expect(r.fx).toBe(20000)
    }
    const r = S.previewCount({ date: '2026-12-10', bal: { [bank.id]: 20000 }, rates: { EUR: 31 } })
    expect(r.fx).toBe(20000)
    expect(r.diff).toBe(0)
  })
})

describe('overspent as shown', () => {
  it('a sliver that shows as NT$0 is not overspending', () => {
    const c = catNamed('Purchases')
    S.addTxn({ date: '2026-12-01', cat: RTA, amt: 1000000, cur: 'TWD' })
    S.setAssigned('2026-12', c.id, 11500)
    S.addTxn({ date: '2026-12-03', cat: c.id, amt: -333, cur: 'EUR' })
    const v = monthView(S.getIndex(), '2026-12', '2026-12')
    expect(v.byId.get(c.id)!.available).toBe(-12)
    expect(v.overspent).toEqual([])
    S.addTxn({ date: '2026-12-04', cat: c.id, amt: -100, cur: 'TWD' })
    expect(monthView(S.getIndex(), '2026-12', '2026-12').overspent.map((x) => x.cat.id)).toEqual([c.id])
  })
})

describe('switching the budget currency', () => {
  it('categories spent to zero stay at zero, and so does Ready to assign', () => {
    const cs = cats()
    const M = '2026-11'
    S.addTxn({ date: '2026-11-01', cat: RTA, amt: 10000000, cur: 'TWD' })
    let left = 10000000
    cs.forEach((c, i) => {
      const a = i === cs.length - 1 ? left : 1111100 + i * 1300
      left -= a
      S.setAssigned(M, c.id, a)
      const p = Math.round(a / 300) * 100
      S.addTxn({ date: '2026-11-05', cat: c.id, amt: -p, cur: 'TWD' })
      S.addTxn({ date: '2026-11-06', cat: c.id, amt: -p, cur: 'TWD' })
      S.addTxn({ date: '2026-11-07', cat: c.id, amt: -(a - 2 * p), cur: 'TWD' })
    })
    S.changeBase('EUR')
    const after = monthView(S.getIndex(), M, M)
    expect(after.readyToAssign).toBe(0)
    expect(after.overspent).toEqual([])
    expect(after.cats.filter((c) => c.available !== 0).map((c) => c.cat.name)).toEqual([])
  })
  it('every category keeps its old available converted once, and the money adds up', () => {
    // the switch happens on a day in the month looked at (its exchange-rate entry is dated today)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 20, 12))
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const cs = cats().slice(0, 5)
    S.addTxn({ date: '2026-10-01', cat: RTA, amt: 7777700, cur: 'TWD' })
    S.addTxn({ date: '2026-11-01', cat: RTA, amt: 1234, cur: 'USD' })
    const before = new Map<string, number>()
    cs.forEach((c, i) => {
      S.setAssigned('2026-10', c.id, 333300 + i * 777)
      S.setAssigned('2026-11', c.id, 111100 + i * 333)
      S.addTxn({ date: '2026-10-09', cat: c.id, amt: -(123456 + i * 1001), cur: 'TWD' })
      S.addTxn({ date: '2026-11-09', cat: c.id, amt: -(4567 + i * 13), cur: 'EUR' })
      S.addTxn({ date: '2026-11-19', cat: c.id, amt: -(99 + i), cur: 'USD' })
    })
    let v = monthView(S.getIndex(), '2026-11', '2026-11')
    for (const c of cs) before.set(c.id, v.byId.get(c.id)!.available)
    const rtaBefore = v.readyToAssign
    S.changeBase('EUR')
    v = monthView(S.getIndex(), '2026-11', '2026-11')
    const conv = (x: number) => Math.sign(x) * Math.round(Math.abs(x) / 34.57)
    for (const c of cs) expect(v.byId.get(c.id)!.available).toBe(conv(before.get(c.id)!))
    expect(v.readyToAssign).toBe(conv(rtaBefore))
    const total = live(S.getDB().txns).reduce((s, t) => s + t.base, 0)
    expect(total).toBe(v.readyToAssign + v.available)
    // the drift is an entry of its own: the income entries are just converted
    const income = live(S.getDB().txns).filter((t) => t.cat === RTA)
    expect(income.find((t) => t.amt === 7777700)!.base).toBe(conv(7777700))
    expect(income.filter((t) => t.kind === 'fx')).toHaveLength(1)
  })
  it('an entry in the new budget currency is exactly its amount, also after an edit', () => {
    const c = cats()[0]
    const t = S.addTxn({ date: '2026-11-05', cat: c.id, amt: -1000, cur: 'EUR' })
    S.updateSettings({ rates: { ...S.settings().rates, EUR: 33 } })
    S.changeBase('EUR')
    expect(S.getDB().txns[t.id].base).toBe(-1000)
    S.updateTxn(t.id, { amt: -2000 })
    expect(S.getDB().txns[t.id].base).toBe(-2000)
  })
})

describe('a missing exchange rate', () => {
  it('is reported, not treated as 1:1', () => {
    expect(tryConvert(5000, 'EUR', 'TWD', {}, 'TWD')).toBeNull()
    expect(tryConvert(5000, 'EUR', 'TWD', { EUR: 34 }, 'TWD')).toBe(170000)
    expect(tryConvert(5000, 'TWD', 'TWD', {}, 'TWD')).toBe(5000)
    expect(convert(5000, 'EUR', 'TWD', {}, 'TWD')).toBe(5000) // screens still get a number
  })
  it('a repeat waits for the rate instead of logging at 1 EUR = 1 TWD', () => {
    const c = cats()[0]
    const t = S.addTxn({ date: '2026-10-05', cat: c.id, amt: -5000, cur: 'EUR' })
    S.setRepeat(t.id, 'month')
    S.updateSettings({ rates: {}, ratesAt: 0 })
    expect(S.logRepeats('2027-01-10')).toEqual([])
    S.updateSettings({ rates: { EUR: 35 }, ratesAt: Date.now() })
    const made = S.logRepeats('2027-01-10')
    expect(made.length).toBeGreaterThan(0)
    for (const m of made) expect(m.base).toBe(-175000)
  })
})

describe('a pasted amount', () => {
  const paste = (value: string) => {
    const el = { value, selectionStart: value.length, setSelectionRange() {} }
    return regroup({ currentTarget: el, inputType: 'insertFromPaste' } as unknown as Event)
  }
  it('keeps its own grouping, and reads as it was written', () => {
    // The field used to drop every dot after the first, leaving "1.234567": 1.23 once a lone dot is the decimal point.
    expect(evalAmount(paste('1.234.567'), 'EUR')).toBe(123456700)
    expect(evalAmount(paste('-1.234.567'), 'EUR')).toBe(-123456700)
    expect(evalAmount(paste('1.234,56'), 'EUR')).toBe(123456)
    expect(evalAmount(paste('€ 12,50'), 'EUR')).toBe(1250)
    expect(evalAmount(paste('1,234.56'), 'EUR')).toBe(123456)
  })
  it('is shown the way the app writes numbers, so typing on keeps its value', () => {
    expect(paste('1.234.567')).toBe('1,234,567')
    expect(paste('1.234,56')).toBe('1,234.56')
    expect(paste('1,200 + 15')).toBe('1,200 + 15')
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { merge } from '../src/lib/merge'
import * as S from '../src/lib/store'
import { emptyDB, live, type DB } from '../src/lib/types'

// Two devices make the same entry repeat before either hears of the other (offline, or before a sync). Each made a
// repeat of its own: the entry pointed at one of them, the other kept logging the same payment beside it, unseen
// until it came due, every month or year after. (Found by the chaos test: seeds 303 and 384 at 400 steps.)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 9, 22, 12))
  S.replaceDB(emptyDB())
  S.updateSettings({ base: 'TWD', rates: {}, savingsTarget: 0 })
  S.seedCategories()
})
afterEach(() => {
  vi.useRealTimers()
})

const cat = () => live(S.getDB().cats)[0].id
const logs = (db: DB, id: string) => live(db.txns).filter((t) => t.rep && t.id !== id)

describe('the same entry made to repeat on two devices', () => {
  it('is one repeat, the newer choice, that logs each payment once', () => {
    const t = S.addTxn({ date: '2026-10-05', cat: cat(), amt: -59900, cur: 'TWD', note: 'Phone bill' })
    const before = S.getDB()
    S.setRepeat(t.id, 'year')
    const here = S.getDB()
    vi.advanceTimersByTime(40)
    S.replaceDB(before)
    S.setRepeat(t.id, 'month')
    const there = S.getDB()
    for (const db of [merge(here, there), merge(there, here)]) {
      expect(live(db.repeats).map((r) => r.every)).toEqual(['month'])
      S.replaceDB(db)
      S.logRepeats('2027-10-31')
      expect(logs(S.getDB(), t.id).map((x) => x.date)).toEqual([
        '2026-11-05', '2026-12-05', '2027-01-05', '2027-02-05', '2027-03-05', '2027-04-05',
        '2027-05-05', '2027-06-05', '2027-07-05', '2027-08-05', '2027-09-05', '2027-10-05',
      ])
    }
  })

  it('stopped and started again, is the same repeat', () => {
    const t = S.addTxn({ date: '2026-10-05', cat: cat(), amt: -59900, cur: 'TWD' })
    S.setRepeat(t.id, 'month')
    const [r] = live(S.getDB().repeats)
    S.setRepeat(t.id, null)
    expect(live(S.getDB().repeats)).toEqual([])
    vi.advanceTimersByTime(1000)
    S.setRepeat(t.id, 'year')
    expect(live(S.getDB().repeats)).toMatchObject([{ id: r.id, every: 'year' }])
    expect(S.getDB().txns[t.id].rep).toBe(r.id)
  })
})

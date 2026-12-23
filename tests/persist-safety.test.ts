import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyDB, type DB, type Txn } from '../src/lib/types'

// Saving on this device when IndexedDB misbehaves: failed writes, a failed startup read, a pull racing a write,
// and what one commit costs. Each tab has its own copy of the app's modules over a stand-in IndexedDB per device.

type Device = { kv: Map<string, unknown>; queue: Promise<unknown>; fail?: boolean; failReads?: number; failWrites?: number }
const devices = new Map<string, Device>()

function deviceOf(name: string): Device {
  let d = devices.get(name)
  if (!d) devices.set(name, (d = { kv: new Map(), queue: Promise.resolve() }))
  return d
}

function idbOf(dev: Device) {
  const clone = <T,>(v: T): T => (v === undefined ? v : structuredClone(v))
  const run = <T,>(fn: () => Promise<T>): Promise<T> => {
    const p = dev.queue.then(fn)
    dev.queue = p.catch(() => {})
    return p
  }
  const now = <T,>(fn: () => T) => run(() => new Promise<T>((r) => setTimeout(() => r(fn()))))
  type Req = { result?: unknown; onsuccess?: () => void }
  const lost = () => Object.assign(new Error('Connection to Indexed Database server lost. Refresh the page to try again'), { name: 'UnknownError' })
  return {
    get: (k: string) => now(() => clone(dev.kv.get(k))),
    getMany: (ks: string[]) => {
      if (dev.failReads) {
        dev.failReads--
        return Promise.reject(lost())
      }
      return now(() => ks.map((k) => clone(dev.kv.get(k))))
    },
    set: (k: string, v: unknown) => now(() => void dev.kv.set(k, clone(v))),
    update: (k: string, f: (v: unknown) => unknown) => now(() => void dev.kv.set(k, clone(f(clone(dev.kv.get(k)))))),
    createStore: () => (_mode: string, callback: (os: unknown) => unknown) =>
      dev.fail || (dev.failWrites && dev.failWrites-- > 0)
        ? Promise.reject(lost())
        : run(() => {
            const reqs: (() => void)[] = []
            const tx: { oncomplete?: () => void } = {}
            const request = (fn: (req: Req) => void): Req => {
              const req: Req = {}
              reqs.push(() => {
                fn(req)
                req.onsuccess?.()
              })
              return req
            }
            const os = {
              transaction: tx,
              get: (k: string) => request((req) => (req.result = clone(dev.kv.get(k)))),
              put: (v: unknown, k: string) => request(() => void dev.kv.set(k, clone(v))),
            }
            const pump = () => {
              const next = reqs.shift()
              if (!next) return tx.oncomplete?.()
              next()
              setTimeout(pump)
            }
            const out = Promise.resolve(callback(os))
            setTimeout(pump)
            return out
          }),
  }
}

const local = new Map<string, string>()
const persistAsked = vi.fn(async () => true)
beforeAll(() => {
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, storage: { persist: persistAsked } }, configurable: true })
  const quiet = { addEventListener() {}, removeEventListener() {} }
  Object.assign(globalThis, {
    window: quiet,
    document: { ...quiet, visibilityState: 'visible' },
    indexedDB: {},
    localStorage: {
      get length() {
        return local.size
      },
      key: (i: number) => [...local.keys()][i] ?? null,
      getItem: (k: string) => local.get(k) ?? null,
      setItem: (k: string, v: string) => void local.set(k, v),
      removeItem: (k: string) => void local.delete(k),
    },
  })
})

beforeEach(() => {
  local.clear()
})

async function modules(device: string) {
  vi.resetModules()
  vi.doMock('idb-keyval', () => idbOf(deviceOf(device)))
  const persist = await import('../src/lib/persist')
  const S = await import('../src/lib/store')
  return { persist, S }
}

async function tab(device: string) {
  const { persist, S } = await modules(device)
  const { db, replayed } = await persist.loadDB()
  if (db) S.replaceDB(db)
  persist.startPersistence({ replayed })
  return { S, persist }
}

function txn(id: string, cat: string): Txn {
  return { id, u: 0, date: '2026-10-01', cat, amt: -100, cur: 'TWD', base: -100 }
}

function budget(tag: string): DB {
  const db = emptyDB()
  db.groups[`g${tag}`] = { id: `g${tag}`, u: 1, name: 'Every day', order: 0 }
  db.cats[`c${tag}`] = { id: `c${tag}`, u: 1, name: 'Living', group: `g${tag}`, order: 0 }
  db.txns[`t${tag}`] = { ...txn(`t${tag}`, `c${tag}`), u: 1 }
  return db
}

function seed(device: string, db: DB) {
  deviceOf(device).kv.set('db', structuredClone(db))
  deviceOf(device).kv.set('dbe', device)
}

const ids = (db: DB) => Object.keys(db.txns).sort()
const stored = (device: string) => deviceOf(device).kv.get('db') as DB
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('IndexedDB writes failing', () => {
  it('keeps the journal of unsaved edits, even past a big batch', async () => {
    seed('f1', budget('F'))
    const t1 = await tab('f1')
    deviceOf('f1').fail = true
    t1.S.commit({ txns: [txn('lunch', 'cF')] })
    t1.S.commit({ txns: [txn('taxi', 'cF')] })
    await t1.S.persistNow()
    expect(t1.persist.localSave()).toBe('failing')
    t1.S.commit({ txns: Array.from({ length: 600 }, (_, i) => txn('b' + i, 'cF')) })
    await t1.S.persistNow()
    // The tab is killed; next launch, IndexedDB works again.
    deviceOf('f1').fail = false
    const t2 = await tab('f1')
    const got = ids(t2.S.getDB())
    expect(got).toContain('lunch')
    expect(got).toContain('taxi')
    expect(got.length).toBe(603)
  })

  it('retries a failed write until it lands, and says so meanwhile', async () => {
    seed('f2', budget('G'))
    const t1 = await tab('f2')
    const heard: string[] = []
    t1.persist.onLocalSave(() => heard.push(t1.persist.localSave()))
    deviceOf('f2').fail = true
    t1.S.commit({ txns: [txn('x', 'cG')] })
    await t1.S.persistNow()
    expect(heard).toEqual(['failing'])
    deviceOf('f2').fail = false
    await wait(1200)
    await t1.S.persistNow()
    expect(ids(stored('f2'))).toContain('x')
    expect(heard).toEqual(['failing', 'saved'])
    expect([...local.keys()].filter((k) => k.startsWith('money-in-order/journal/'))).toEqual([])
  })
})

describe('a failed write retried after a later one landed', () => {
  it('never writes its older snapshot over the newer one', async () => {
    seed('f3', budget('H'))
    const t1 = await tab('f3')
    // The first write fails, the one right behind it (holding both edits) lands.
    deviceOf('f3').failWrites = 1
    t1.S.commit({ txns: [txn('first', 'cH')] })
    const w1 = t1.S.persistNow()
    t1.S.commit({ txns: [txn('second', 'cH')] })
    const w2 = t1.S.persistNow()
    await Promise.all([w1, w2])
    expect(ids(stored('f3'))).toEqual(['first', 'second', 'tH'])
    // The retry of the failed write comes later: it must not take 'second' back out.
    await wait(1200)
    await t1.S.persistNow()
    expect(ids(stored('f3'))).toEqual(['first', 'second', 'tH'])
    // The tab is closed: the next launch still has both.
    const t2 = await tab('f3')
    expect(ids(t2.S.getDB())).toEqual(['first', 'second', 'tH'])
  })
})

describe('IndexedDB read failing at startup', () => {
  it('never opens an empty budget over the stored one', async () => {
    seed('r1', budget('R'))
    deviceOf('r1').failReads = 5
    const { persist, S } = await modules('r1')
    await expect(persist.loadDB()).rejects.toBeInstanceOf(persist.StorageError)
    // Even if something went on to write, nothing reaches IndexedDB.
    deviceOf('r1').failReads = 0
    persist.startPersistence({ replayed: false })
    S.seedCategories()
    await S.persistNow()
    expect(stored('r1')).toEqual(budget('R'))
  })

  it('tries once more with a new connection', async () => {
    seed('r2', budget('S'))
    deviceOf('r2').failReads = 1
    const t = await tab('r2')
    expect(ids(t.S.getDB())).toEqual(['tS'])
  })
})

describe('a pull racing a write', () => {
  for (const delay of [0, 1, 2, 3, 4, 5, 6, 8])
    it(`keeps the other tab's entry (delay ${delay})`, async () => {
      const dev = 'race' + delay
      seed(dev, budget('Q'))
      const a = await tab(dev)
      const b = await tab(dev)
      b.S.commit({ txns: [txn('fromB', 'cQ')] })
      await b.S.persistNow()
      a.S.commit({ txns: [txn('fromA', 'cQ')] })
      const p = a.S.pullNow()
      for (let i = 0; i < delay; i++) await new Promise((r) => setTimeout(r))
      const f = a.S.persistNow()
      await Promise.all([p, f])
      expect(ids(stored(dev))).toContain('fromB')
      await wait(300)
      await a.S.persistNow()
      expect(ids(stored(dev))).toEqual(['fromA', 'fromB', 'tQ'])
    })
})

describe('what one commit costs', () => {
  it('journals a batch once', async () => {
    seed('j', budget('J'))
    const t1 = await tab('j')
    const ls = globalThis.localStorage as Storage
    const orig = ls.setItem
    let calls = 0
    ls.setItem = (k: string, v: string) => {
      calls++
      orig(k, v)
    }
    t1.S.commit({ txns: Array.from({ length: 400 }, (_, i) => txn('k' + i, 'cJ')) })
    ls.setItem = orig
    expect(calls).toBe(1)
    await t1.S.persistNow()
  })

  it('a commit that changes nothing neither saves nor tells anyone', async () => {
    seed('n', budget('N'))
    const t1 = await tab('n')
    await t1.S.persistNow()
    let heard = 0
    t1.S.subscribe(() => heard++)
    t1.S.commit({ txns: [budget('N').txns.tN] })
    t1.S.commit({})
    expect(heard).toBe(0)
  })

  it('asks the browser to keep the data once something was saved', async () => {
    persistAsked.mockClear()
    seed('p', budget('P'))
    const t1 = await tab('p')
    expect(persistAsked).not.toHaveBeenCalled()
    t1.S.commit({ txns: [txn('a', 'cP')] })
    await t1.S.persistNow()
    t1.S.commit({ txns: [txn('b', 'cP')] })
    await t1.S.persistNow()
    expect(persistAsked).toHaveBeenCalledTimes(1)
  })
})

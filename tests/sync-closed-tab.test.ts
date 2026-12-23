/// <reference types="node" />
import { AsyncLocalStorage } from 'node:async_hooks'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyDB, type DB, type Txn } from '../src/lib/types'
import { bucket, objects } from './fake-r2'
import { vault } from '../worker/vault'

// A tab closed right after an edit, before it uploaded it, while another tab of the device stays open: the edit is
// saved on the device (in IndexedDB, or only in the closed tab's journal), and the open tab takes it in. It took it
// in as another tab's edit, which that tab would upload, so nobody uploaded it, and its sync state, saved over the
// closed tab's, no longer said anything was waiting. (Found by the chaos test: seeds 77 and 1201 at 400 steps.)
//
// The harness is tests/tabs.test.ts's, plus closing a tab: from then on, what it started never finishes.

/** The tab whose work is running (it carries through timers and promises). */
const running = new AsyncLocalStorage<{ closed: boolean }>()
const never = <T,>() => new Promise<T>(() => {})

type Device = { kv: Map<string, unknown>; queue: Promise<unknown> }
const devices = new Map<string, Device>()

function deviceOf(name: string): Device {
  let d = devices.get(name)
  if (!d) devices.set(name, (d = { kv: new Map(), queue: Promise.resolve() }))
  return d
}

/** idb-keyval over one device's stand-in IndexedDB. */
function idbOf(dev: Device) {
  const clone = <T,>(v: T): T => (v === undefined ? v : structuredClone(v))
  // Transactions of one device run one after another, as in IndexedDB.
  const run = <T,>(fn: () => Promise<T>): Promise<T> => {
    if (running.getStore()?.closed) return never()
    const p = dev.queue.then(fn)
    dev.queue = p.catch(() => {})
    return p
  }
  const now = <T,>(fn: () => T) => run(() => new Promise<T>((r) => setTimeout(() => r(fn()))))
  type Req = { result?: unknown; onsuccess?: () => void }
  return {
    get: (k: string) => now(() => clone(dev.kv.get(k))),
    getMany: (ks: string[]) => now(() => ks.map((k) => clone(dev.kv.get(k)))),
    set: (k: string, v: unknown) => now(() => void dev.kv.set(k, clone(v))),
    update: (k: string, f: (v: unknown) => unknown) => now(() => void dev.kv.set(k, clone(f(clone(dev.kv.get(k)))))),
    createStore: () => (_mode: string, callback: (os: unknown) => unknown) =>
      run(() => {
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

// The sync server: the real vault handler over an in-memory R2 bucket.
const accounts = new Set<string>()
let uploads = 0
async function server(url: string, init: RequestInit = {}): Promise<Response> {
  if (init.method === 'PUT' || init.method === 'POST') uploads++
  if (running.getStore()?.closed) return never()
  const id = url.split('/').pop()!
  const method = init.method ?? 'GET'
  if (url.startsWith('/api/account/')) {
    if (method === 'PUT') {
      if (accounts.has(id)) return new Response(null, { status: 409 })
      accounts.add(id)
      return new Response(null, { status: 201 })
    }
    return new Response(null, { status: accounts.has(id) ? 200 : 404 })
  }
  return vault(new Request('http://local' + url, { method, headers: init.headers, body: init.body }), id, bucket)
}

const local = new Map<string, string>()
beforeAll(() => {
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true })
  // Every tab listens on the one window and document; these tests never fire their events.
  const quiet = { addEventListener() {}, removeEventListener() {} }
  Object.assign(globalThis, {
    window: quiet,
    document: { ...quiet, visibilityState: 'visible' },
    fetch: server,
    // tabs hear of each other only when a test says so
    BroadcastChannel: undefined,
    localStorage: {
      get length() {
        return local.size
      },
      key: (i: number) => [...local.keys()][i] ?? null,
      getItem: (k: string) => local.get(k) ?? null,
      setItem: (k: string, v: string) => void (running.getStore()?.closed || local.set(k, v)),
      removeItem: (k: string) => void (running.getStore()?.closed || local.delete(k)),
    },
  })
})

beforeEach(() => {
  local.clear()
})

/** Open a tab of the app on a device; `run` runs something in it, `close` closes it. */
async function tab(device: string) {
  const me = { closed: false }
  return running.run(me, async () => {
    vi.resetModules()
    vi.doMock('idb-keyval', () => idbOf(deviceOf(device)))
    const persist = await import('../src/lib/persist')
    const S = await import('../src/lib/store')
    const sync = await import('../src/lib/sync')
    const { db, replayed } = await persist.loadDB()
    if (db) S.replaceDB(db)
    persist.startPersistence({ replayed })
    await sync.initSync({ dirty: replayed })
    return {
      S,
      sync,
      run: <T,>(fn: () => T) => running.run(me, fn),
      close: () => void (me.closed = true),
    }
  })
}

function txn(id: string, cat: string): Txn {
  return { id, u: 0, date: '2026-10-01', cat, amt: -100, cur: 'TWD', base: -100 }
}

const ids = (db: DB) => Object.keys(db.txns).sort()

beforeEach(() => objects.clear())

/** A laptop with two tabs and a phone, all syncing one budget. */
async function setup(name: string, CODE: string) {
  const db = emptyDB()
  db.groups.g = { id: 'g', u: 1, name: 'Every day', order: 0 }
  db.cats.c = { id: 'c', u: 1, name: 'Living', group: 'g', order: 0 }
  deviceOf(name).kv.set('db', db)
  deviceOf(name).kv.set('dbe', name)
  const t1 = await tab(name)
  await t1.run(() => t1.sync.enableSync(CODE))
  const t2 = await tab(name)
  await t2.run(() => t2.sync.syncNow())
  const phone = await tab(`${name}-phone`)
  expect(await phone.run(() => phone.sync.join(CODE, 'a@example.com'))).toBe('joined')
  return { t1, t2, phone }
}

describe('a tab closed right after an edit, before uploading it', () => {
  it('saved on the device: the tab still open uploads it', async () => {
    const { t1, t2, phone } = await setup('laptop-a', 'ABCDE-FGHJK-MNPQR-STUVW')
    await t1.run(async () => {
      t1.S.commit({ txns: [txn('closing', 'c')] })
      await t1.S.persistNow()
    })
    t1.close()
    // The open tab takes it in from IndexedDB (another tab's write) and syncs (another edit, a minute passing).
    await t2.run(async () => {
      await t2.S.pullNow()
      expect(ids(t2.S.getDB())).toEqual(['closing'])
      await t2.sync.syncNow()
    })
    expect(t2.sync.syncStatus().dirty).toBe(false)
    await phone.run(() => phone.sync.syncNow())
    expect(ids(phone.S.getDB())).toEqual(['closing'])
  })

  it('only in its journal: the tab still open uploads it at its next sync', async () => {
    const { t1, t2, phone } = await setup('laptop-b', 'BCDEF-GHJKM-NPQRS-TUVWX')
    t1.run(() => t1.S.commit({ txns: [txn('journaled', 'c')] }))
    t1.close()
    await t2.run(() => t2.sync.syncNow())
    await phone.run(() => phone.sync.syncNow())
    expect(ids(phone.S.getDB())).toEqual(['journaled'])
  })

  it('two tabs both open: each sends its own, and they settle', async () => {
    const { t1, t2, phone } = await setup('laptop-c', 'CDEFG-HJKMN-PQRST-UVWXY')
    await t1.run(async () => {
      t1.S.commit({ txns: [txn('one', 'c')] })
      await t1.S.persistNow()
    })
    await t2.run(async () => {
      t2.S.commit({ txns: [txn('two', 'c')] })
      await t2.S.persistNow()
    })
    uploads = 0
    for (let i = 0; i < 3; i++) {
      await t2.run(() => t2.sync.syncNow())
      await t1.run(() => t1.sync.syncNow())
    }
    expect([t1.sync.syncStatus().dirty, t2.sync.syncStatus().dirty]).toEqual([false, false])
    expect(uploads).toBeLessThanOrEqual(3)
    const before = uploads
    await t2.run(() => t2.sync.syncNow())
    await t1.run(() => t1.sync.syncNow())
    expect(uploads).toBe(before)
    await phone.run(() => phone.sync.syncNow())
    expect(ids(phone.S.getDB())).toEqual(['one', 'two'])
  })
})

/// <reference types="node" />
import { AsyncLocalStorage } from 'node:async_hooks'
import { createDecipheriv, createHash, hkdfSync, webcrypto } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { vault as vaultHandler } from '../worker/vault'
import { bucket, objects } from './fake-r2'
import { check } from './fixtures/check'
import { addMonths, monthOf, pad } from '../src/lib/dates'
import { settingsOf } from '../src/lib/budget'
import { merge, repair } from '../src/lib/merge'
import { convert } from '../src/lib/money'
import { COLLECTIONS, emptyDB, live, RTA, type Category, type DB, type Rec, type Target } from '../src/lib/types'

// Chaos: two or three devices (one of them sometimes with two tabs) share one budget over the real sync server
// (worker/vault.ts over an in-memory R2) with real WebCrypto and gzip, while everything around them misbehaves:
//
//   the network   requests fail, hang until they time out, answer 5xx or 429, land on the server after the device
//                 gave up, or land and lose their answer; devices go offline (and back online) for a while
//   storage       IndexedDB writes fail (lost connection, quota) or stall; localStorage fills up
//   the app       killed at any moment (in-memory state gone, reopened from IndexedDB and the journal), sent to
//                 the background and back
//   clocks        each device's clock is off by its own amount and now and then steps back (or forward)
//
// Afterwards everything heals and the app is left to its own timers. Then: every device holds the same budget as the
// server; nothing that was ever saved (IndexedDB, a journal, the server) is lost; nothing deleted comes back unless
// edited after the delete; nothing appears twice or from nowhere; no tab is left stuck; the money adds up.
//
// Each run is repeatable for its seed: real crypto runs one operation at a time, and while one runs the rest of the
// world stands still (see turn), so the same seed interleaves the same way.
//
//   CHAOS_SEEDS=100 CHAOS_STEPS=400 npx vitest run tests/chaos.test.ts      hunt harder
//   CHAOS_SEED=17 CHAOS_LOG=1 npx vitest run tests/chaos.test.ts            replay one seed, printing every step

type Store = typeof import('../src/lib/store')
type Sync = typeof import('../src/lib/sync')
type Persist = typeof import('../src/lib/persist')
type Row = Record<string, unknown>

const env = process.env
const SEED0 = Number(env.CHAOS_SEED0 ?? 1)
const SEEDS = env.CHAOS_SEED ? [Number(env.CHAOS_SEED)] : Array.from({ length: Number(env.CHAOS_SEEDS ?? 4) }, (_, i) => SEED0 + i)
const STEPS = Number(env.CHAOS_STEPS ?? 150)
const LOG = !!env.CHAOS_LOG

// ---------------------------------------------------------------- randomness

function mulberry(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

class Rand {
  constructor(readonly next: () => number) {}
  int(n: number): number {
    return Math.floor(this.next() * n)
  }
  chance(p: number): boolean {
    return this.next() < p
  }
  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)]
  }
  weighted<T>(items: readonly (readonly [number, T])[]): T {
    let x = this.next() * items.reduce((s, [w]) => s + w, 0)
    for (const [w, v] of items) if ((x -= w) < 0) return v
    return items[items.length - 1][1]
  }
}

/** What happens (steps and user actions). */
let R = new Rand(mulberry(1))
/** How long each await takes, in turns. */
let L = new Rand(mulberry(2))
/** Random bytes: ids, IVs, keys. */
let B = new Rand(mulberry(3))
/** Which request fails, and how. */
let F = new Rand(mulberry(4))

// ---------------------------------------------------------------- the world

type IdbFault = 'ok' | 'fail' | 'stall'

interface Dev {
  name: string
  kv: Map<string, unknown>
  queue: Promise<unknown>
  ls: Map<string, string>
  tabs: Tab[]
  /** how far this device's clock is off */
  skew: number
  offline: boolean
  /** the share of requests that go wrong */
  flaky: number
  idb: IdbFault
  /** resolves when a stall ends */
  unstall: Promise<void>
  release: () => void
  lsFull: boolean
}

type Listener = { on: 'window' | 'document'; type: string; fn: (e: unknown) => void }

interface Tab {
  id: string
  dev: Dev
  S: Store
  sync: Sync
  persist: Persist
  dead: boolean
  ready: boolean
  broken?: string
  hidden: boolean
  channels: FakeChannel[]
  listeners: Listener[]
}

const ctx = new AsyncLocalStorage<Tab>()
const devices: Dev[] = []
let tabNo = 0
let inflight = 0
let idbOps = 0
const dbg = { idb: 0, net: 0, late: 0, conc: 0, kill: 0 }
const harness: string[] = []
let log: string[] = []
let stepNo = 0

function note(s: string) {
  const line = `${String(stepNo).padStart(3)} ${s}`
  log.push(line)
  if (LOG) console.log(line)
}

const realImmediate = globalThis.setImmediate
/** Crypto operations running now: the rest of the world waits for them (so runs repeat exactly). */
let cryptoBusy = 0
/** One event-loop turn of the simulated world (turns spent waiting on real crypto don't count). */
async function turn() {
  do await new Promise<void>((r) => realImmediate(r))
  while (cryptoBusy > 0)
}
async function lag(n: number) {
  for (let i = 0; i < n; i++) await turn()
}
const hang = <T,>(): Promise<T> => new Promise<T>(() => {})

async function settle() {
  for (let i = 0, quiet = 0; quiet < 2; i++) {
    await turn()
    quiet = inflight === 0 ? quiet + 1 : 0
    if (i > 500_000) throw new Error(`harness: never settles (inflight ${inflight}, crypto ${cryptoBusy}, requests ${stats.requests}, idb ${idbOps} ${JSON.stringify(dbg)})`)
  }
}

/** Wait on something outside the simulated world's own work (fake time, a stall) without counting as busy. */
async function idle<T>(p: Promise<T>): Promise<T> {
  inflight--
  try {
    return await p
  } finally {
    inflight++
  }
}

/** Resolves when a tab is killed (its transaction in flight never completes). */
const died = new WeakMap<Tab, { promise: Promise<void>; resolve: () => void }>()
function deathOf(t: Tab) {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  died.set(t, { promise, resolve })
}

const alive = (): Tab[] => devices.flatMap((d) => d.tabs)

// ---------------------------------------------------------------- time

interface Timer {
  at: number
  seq: number
  fn: () => void
  every: number
  owner: Tab | undefined
}
const START = new Date(2026, 9, 22, 9, 0, 0).getTime()
const timers = new Map<number, Timer>()
let clock = START
let timerSeq = 0
let timerIds = 0
let realTimers = false
const real = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  abortTimeout: AbortSignal.timeout,
}

function addTimer(fn: (...a: unknown[]) => void, ms: unknown, args: unknown[], every: number): number {
  const id = ++timerIds
  const owner = ctx.getStore()
  if (owner?.dead) return id
  timers.set(id, { at: clock + Math.max(0, Number(ms) || 0), seq: ++timerSeq, fn: () => fn(...args), every, owner })
  return id
}

const fakeTimers = {
  setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    realTimers ? real.setTimeout(fn, ms, ...args) : addTimer(fn, ms, args, 0),
  setInterval: (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    realTimers ? real.setInterval(fn, ms, ...args) : addTimer(fn, ms, args, Math.max(1, Number(ms) || 0)),
  clearTimeout: (id: unknown) => (typeof id === 'number' ? void timers.delete(id) : real.clearTimeout(id as never)),
  clearInterval: (id: unknown) => (typeof id === 'number' ? void timers.delete(id) : real.clearInterval(id as never)),
}

function setClock(t: number) {
  clock = t
  vi.setSystemTime(t)
}

/** Let `ms` pass, firing every timer that falls due on the way, one at a time. */
async function advance(ms: number) {
  const until = clock + ms
  for (;;) {
    let next: [number, Timer] | null = null
    for (const e of timers) if (!next || e[1].at < next[1].at || (e[1].at === next[1].at && e[1].seq < next[1].seq)) next = e
    if (!next || next[1].at > until) break
    const [id, t] = next
    if (t.at > clock) setClock(t.at)
    if (t.every) {
      t.at += t.every
      t.seq = ++timerSeq
    } else timers.delete(id)
    if (t.owner?.dead) continue
    if (t.owner) ctx.run(t.owner, t.fn)
    else t.fn()
    await settle()
  }
  setClock(until)
}

/** A wait on fake time (owned by the running tab). */
const sleep = (ms: number) => new Promise<void>((r) => fakeTimers.setTimeout(() => r(), ms))

/** AbortSignal.timeout on fake time. */
function timeoutSignal(ms: number): AbortSignal {
  const c = new AbortController()
  fakeTimers.setTimeout(() => c.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms)
  return c.signal
}

function aborted(signal: AbortSignal | null | undefined): Promise<never> {
  if (!signal) return hang()
  return new Promise<never>((_, reject) => {
    if (signal.aborted) return reject(signal.reason)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

// ---------------------------------------------------------------- crypto (real, one operation at a time) and gzip

const subtle = webcrypto.subtle as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
let cryptoChain: Promise<unknown> = Promise.resolve()
const trackedSubtle = new Proxy(
  {},
  {
    get(_t, name: string) {
      const fn = subtle[name]
      if (typeof fn !== 'function') return fn
      return (...args: unknown[]) => {
        inflight++
        cryptoBusy++
        const p = cryptoChain.then(() => fn.apply(webcrypto.subtle, args))
        cryptoChain = p.catch(() => {})
        return p.finally(() => {
          inflight--
          cryptoBusy--
        })
      }
    },
  },
)

function hex4(n: number) {
  return Array.from({ length: n }, () => B.int(256).toString(16).padStart(2, '0')).join('')
}

const fakeCrypto = {
  getRandomValues<T extends ArrayBufferView | null>(a: T): T {
    if (a) {
      const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
      for (let i = 0; i < u.length; i++) u[i] = B.int(256)
    }
    return a
  },
  randomUUID: () => `${hex4(4)}-${hex4(2)}-4${hex4(2).slice(1)}-a${hex4(2).slice(1)}-${hex4(6)}` as `${string}-${string}-${string}-${string}-${string}`,
  subtle: trackedSubtle,
}

/** Real gzip, done at once (so a sync never waits on the thread pool). */
function zipStream(fn: (b: Buffer) => Buffer) {
  return class extends TransformStream<Uint8Array, Uint8Array> {
    constructor(_format?: string) {
      const parts: Buffer[] = []
      super({
        transform(chunk) {
          parts.push(Buffer.from(chunk))
        },
        flush(c) {
          c.enqueue(new Uint8Array(fn(Buffer.concat(parts))))
        },
      })
    }
  }
}

// ---------------------------------------------------------------- IndexedDB and localStorage, per device, with faults

function idbError(): DOMException {
  return F.chance(0.5)
    ? new DOMException('Connection to Indexed Database server lost. Refresh the page to try again', 'UnknownError')
    : new DOMException('The quota has been exceeded.', 'QuotaExceededError')
}

function idbOf(t: Tab) {
  const dev = t.dev
  const clone = <T,>(v: T): T => (v === undefined ? v : structuredClone(v))
  /** One transaction after another; a dead tab's never run (nor answer); a stalled device answers once it's over. */
  function run<T>(fn: (fail: boolean, gone: () => void) => T | Promise<T>): Promise<T> {
    if (t.dead) return hang()
    let counted = false
    /** this request is over for the world (done, or its tab died mid-transaction) */
    const gone = () => {
      if (counted) inflight--
      counted = false
    }
    return new Promise<T>((resolve, reject) => {
      // waiting behind another transaction (perhaps a stalled one) isn't work of its own
      dev.queue = dev.queue.then(async () => {
        inflight++
        counted = true
        try {
          await lag(L.int(3))
          while (dev.idb === 'stall' && !t.dead) await idle(dev.unstall)
          if (t.dead) return
          idbOps++
          const v = await Promise.race([fn(dev.idb === 'fail', gone), died.get(t)!.promise])
          if (!t.dead) resolve(v as T)
        } catch (e) {
          if (!t.dead) reject(e)
        } finally {
          gone()
        }
      })
    })
  }
  const simple = <T,>(fn: () => T) =>
    run((fail) => {
      if (fail) throw idbError()
      return fn()
    })
  type Req = { result?: unknown; onsuccess?: () => void }
  return {
    get: (k: string) => simple(() => clone(dev.kv.get(k))),
    getMany: (ks: string[]) => simple(() => ks.map((k) => clone(dev.kv.get(k)))),
    set: (k: string, v: unknown) => {
      const c = clone(v)
      return simple(() => void dev.kv.set(k, c))
    },
    update: (k: string, f: (v: unknown) => unknown) => simple(() => void dev.kv.set(k, clone(f(clone(dev.kv.get(k)))))),
    createStore: () => (_mode: string, callback: (os: unknown) => unknown) =>
      run(
        (fail, gone) =>
          new Promise((resolve, reject) => {
            // A failure either refuses the transaction outright or aborts it after its requests ran.
            if (fail && F.chance(0.5)) return reject(idbError())
            const reqs: (() => void)[] = []
            const writes = new Map<string, unknown>()
            const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; error?: unknown } = {}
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
              get: (k: string) => request((req) => (req.result = clone(writes.has(k) ? writes.get(k) : dev.kv.get(k)))),
              put: (v: unknown, k: string) => {
                const c = clone(v)
                return request(() => void writes.set(k, c))
              },
            }
            let out: unknown
            try {
              out = callback(os)
            } catch (e) {
              return reject(e)
            }
            const pump = async () => {
              for (;;) {
                await turn()
                if (t.dead) return gone()
                const next = reqs.shift()
                if (next) {
                  next()
                  continue
                }
                if (fail) {
                  tx.error = idbError()
                  tx.onerror?.()
                  return
                }
                for (const [k, v] of writes) dev.kv.set(k, v)
                if (writes.has('db')) observeStored(dev)
                tx.oncomplete?.()
                return
              }
            }
            void pump()
            Promise.resolve(out).then(resolve, reject)
          }),
      ),
  }
}

function lsHere(): Map<string, string> | null {
  const t = ctx.getStore()
  if (!t) {
    harness.push('localStorage used outside a tab')
    return null
  }
  return t.dev.ls
}

const fakeLocalStorage = {
  get length() {
    return lsHere()?.size ?? 0
  },
  key: (i: number) => [...(lsHere()?.keys() ?? [])][i] ?? null,
  getItem: (k: string) => lsHere()?.get(k) ?? null,
  setItem: (k: string, v: string) => {
    const t = ctx.getStore()
    if (t?.dead) return
    if (t?.dev.lsFull) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    lsHere()?.set(k, v)
    if (t && k.startsWith('money-in-order/journal/')) observeJournal(t.dev, v)
  },
  removeItem: (k: string) => {
    if (!ctx.getStore()?.dead) lsHere()?.delete(k)
  },
}

// ---------------------------------------------------------------- BroadcastChannel, window and document per tab

let loading: Tab | null = null
const mail: { to: FakeChannel }[] = []

class FakeChannel {
  onmessage: ((e: { data: unknown }) => void) | null = null
  readonly tab: Tab
  constructor(readonly name: string) {
    if (!loading) throw new Error('harness: BroadcastChannel opened outside a tab')
    this.tab = loading
    loading.channels.push(this)
  }
  postMessage(_data: unknown) {
    if (this.tab.dead) return
    for (const t of this.tab.dev.tabs) if (t !== this.tab) for (const c of t.channels) if (c.name === this.name) mail.push({ to: c })
  }
  close() {}
}

function deliverOne(i: number) {
  const [m] = mail.splice(i, 1)
  if (m && !m.to.tab.dead && m.to.onmessage) {
    const fn = m.to.onmessage
    ctx.run(m.to.tab, () => fn({ data: 1 }))
  }
}

async function deliverAll() {
  while (mail.length) {
    deliverOne(0)
    await settle()
  }
}

function listenerTarget(on: Listener['on']) {
  return {
    addEventListener(type: string, fn: (e: unknown) => void) {
      const t = ctx.getStore() ?? loading
      if (!t) return void harness.push(`${on} listener outside a tab`)
      t.listeners.push({ on, type, fn })
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const t = ctx.getStore() ?? loading
      if (t) t.listeners = t.listeners.filter((l) => !(l.on === on && l.type === type && l.fn === fn))
    },
  }
}
const fakeWindow = listenerTarget('window')
const fakeDocument = Object.assign(listenerTarget('document'), {
  get visibilityState() {
    return ctx.getStore()?.hidden ? 'hidden' : 'visible'
  },
})
const fakeNavigator = {
  get onLine() {
    return !ctx.getStore()?.dev.offline
  },
}

function dispatch(t: Tab, on: Listener['on'], type: string) {
  if (t.dead) return
  for (const l of t.listeners.filter((x) => x.on === on && x.type === type)) ctx.run(t, () => l.fn({ type }))
}

// ---------------------------------------------------------------- the network: the real vault handler, with faults

type NetFault = 'reject' | 'hang' | 'status5xx' | 'busy' | 'lost' | 'late' | 'slow'
const stats = { requests: 0, faults: 0, kills: 0, idbFaults: 0, offline: 0, clockSteps: 0, changeBase: 0, broken: 0 }

async function applied(url: string, method: string, init: RequestInit): Promise<Response> {
  const id = url.split('/').pop()!
  const res = await vaultHandler(new Request('http://local' + url, { method, headers: init.headers, body: init.body as BodyInit }), id, bucket)
  // read now, so the reply is final the moment the server is done
  const body = method === 'HEAD' || res.status === 204 ? null : await res.text()
  return new Response(body, { status: res.status, headers: res.headers })
}

async function server(input: unknown, init: RequestInit = {}): Promise<Response> {
  const url = String(input)
  const t = ctx.getStore()
  if (!t) {
    harness.push(`fetch outside a tab: ${url}`)
    return hang()
  }
  if (t.dead) return hang()
  if (!url.startsWith('/api/vault/')) {
    harness.push(`unexpected request ${url}`)
    return new Response(null, { status: 404 })
  }
  const method = init.method ?? 'GET'
  const dev = t.dev
  stats.requests++
  inflight++; dbg.net++
  try {
    await lag(L.int(3))
    if (t.dead) return hang()
    if (dev.offline) throw new TypeError('Failed to fetch')
    const fault: NetFault | null =
      dev.flaky && F.chance(dev.flaky)
        ? F.weighted([
            [3, 'reject'],
            [2, 'hang'],
            [3, 'status5xx'],
            [2, 'busy'],
            [3, 'lost'],
            [2, 'late'],
            [2, 'slow'],
          ] as const)
        : null
    if (fault) stats.faults++
    switch (fault) {
      case 'reject':
        throw new TypeError('Failed to fetch')
      case 'hang':
        return await idle(aborted(init.signal))
      case 'status5xx':
        return new Response('Upstream trouble', { status: F.pick([500, 502, 503]) })
      case 'busy':
        return new Response('Slow down', { status: 429 })
      case 'late': {
        // The device gives up waiting; the request reaches the server after that.
        try {
          await idle(aborted(init.signal))
        } finally {
          inflight++; dbg.late++
          void ctx.run(t, async () => {
            try {
              await lag(1 + L.int(5))
              await applied(url, method, init)
            } finally {
              inflight--; dbg.late--
            }
          })
        }
        return hang()
      }
      case 'slow':
        await idle(Promise.race([sleep(1000 + F.int(40_000)), aborted(init.signal)]))
        break
    }
    if (t.dead) return hang()
    const res = await applied(url, method, init)
    if (fault === 'lost') throw new TypeError('Failed to fetch')
    await lag(L.int(3))
    if (t.dead) return hang()
    if (dev.offline) throw new TypeError('Failed to fetch')
    if (init.signal?.aborted) throw init.signal.reason
    return res
  } finally {
    inflight--; dbg.net--
  }
}

/** What the server holds, opened with the budget's key (snapshot merged with every change). */
let vaultId = ''
let vaultKey: Buffer = Buffer.alloc(32)
function openBlob(body: string): DB {
  const [, iv, ct] = body.split('.')
  const b = Buffer.from(ct, 'base64')
  const d = createDecipheriv('aes-256-gcm', vaultKey, Buffer.from(iv, 'base64'))
  d.setAuthTag(b.subarray(b.length - 16))
  return JSON.parse(gunzipSync(Buffer.concat([d.update(b.subarray(0, b.length - 16)), d.final()])).toString()).db as DB
}
function serverDB(): DB | null {
  const snap = objects.get(`vaults/${vaultId}`)
  if (!snap) return null
  let db = merge(emptyDB(), openBlob(snap.data))
  for (const [k, e] of objects) if (k.startsWith(`vault-changes/${vaultId}/`)) db = merge(db, openBlob(e.data))
  return db
}
/**
 * The server's budget as every device opens it: repaired (see merge.ts repair). A device converts an amount left in
 * an old budget currency on its own, the same way on every device, and doesn't upload that: the server keeps it as
 * it was until the entry is next edited.
 */
function serverOpened(): DB | null {
  const db = serverDB()
  return db && repair(db)
}
function serverVersion(): string {
  return [...objects].filter(([k]) => k.includes(vaultId)).map(([k, e]) => `${k}@${e.etag}`).sort().join(',')
}

// ---------------------------------------------------------------- tabs

async function openTab(dev: Dev): Promise<Tab | null> {
  const t = { id: `${dev.name}#${++tabNo}`, dev, dead: false, ready: false, hidden: false, channels: [], listeners: [] } as unknown as Tab
  deathOf(t)
  vi.resetModules()
  vi.doMock('idb-keyval', () => idbOf(t))
  const random = Math.random
  Math.random = () => B.next()
  loading = t
  realTimers = true
  try {
    t.persist = await import('../src/lib/persist')
    t.S = await import('../src/lib/store')
    t.sync = await import('../src/lib/sync')
  } finally {
    Math.random = random
    loading = null
    realTimers = false
  }
  // as main.tsx boots it
  void ctx.run(t, async () => {
    try {
      const { db, replayed } = await t.persist.loadDB()
      if (t.dead) return
      if (db) t.S.replaceDB(db)
      t.persist.startPersistence({ replayed })
      t.ready = true
      dev.tabs.push(t)
      void t.sync.initSync({ dirty: replayed })
    } catch (e) {
      t.broken = String(e)
    }
  })
  // a stalled IndexedDB makes the start wait for its timeouts
  for (let i = 0; i < 60 && !t.ready && !t.broken; i++) {
    await settle()
    if (!t.ready && !t.broken) await advance(500)
  }
  if (!t.ready) {
    note(`open ${t.id} failed: ${t.broken ?? 'never started'}`)
    stats.broken++
    kill(t)
    return null
  }
  await settle()
  note(`open ${t.id}`)
  return t
}

function kill(t: Tab) {
  t.dead = true
  died.get(t)?.resolve()
  const i = t.dev.tabs.indexOf(t)
  if (i >= 0) t.dev.tabs.splice(i, 1)
  for (const [id, x] of timers) if (x.owner === t) timers.delete(id)
  for (let i = mail.length - 1; i >= 0; i--) if (mail[i].to.tab === t) mail.splice(i, 1)
}

async function act<T>(t: Tab, fn: () => Promise<T> | T): Promise<T> {
  const out = await ctx.run(t, async () => fn())
  await settle()
  return out
}

// ---------------------------------------------------------------- the model: every durable write

function stampsOf(r: Rec) {
  return r.f && r.f.$ === r.u ? r.f : null
}
function baseOf(r: Rec): number {
  return stampsOf(r)?._ ?? r.u
}
function stampOf(r: Rec, k: string): number {
  const f = stampsOf(r)
  return f ? (f[k] ?? f._ ?? r.u) : r.u
}
const OWN = new Set(['id', 'u', 'd', 'f'])
function fieldsOf(r: Rec): string[] {
  const out = new Set<string>()
  for (const k in r) if (!OWN.has(k)) out.add(k)
  const f = stampsOf(r)
  if (f) for (const k in f) if (k !== '$' && k !== '_') out.add(k)
  return [...out]
}
const rank = (v: unknown) => (v === undefined ? '' : JSON.stringify(v))
function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  )
}
function norm(r: Rec): string {
  const base = baseOf(r)
  const fields: [string, number, string][] = []
  for (const k of fieldsOf(r)) {
    const v = (r as unknown as Row)[k]
    const s = stampOf(r, k)
    if (v === undefined && s === base) continue
    fields.push([k, s, v === undefined ? '-' : canon(v)])
  }
  fields.sort((a, b) => (a[0] < b[0] ? -1 : 1))
  return JSON.stringify([r.u, r.d ? 1 : 0, base, fields])
}
function normDB(db: DB): Map<string, string> {
  const out = new Map<string, string>()
  for (const name of COLLECTIONS) {
    const coll = (db[name] ?? {}) as Record<string, Rec>
    for (const id of Object.keys(coll).sort()) out.set(`${name}|${id}`, norm(coll[id]))
  }
  return out
}
function diffDB(a: DB, b: DB, max = 6): string[] {
  const na = normDB(a)
  const nb = normDB(b)
  const out: string[] = []
  for (const k of new Set([...na.keys(), ...nb.keys()])) {
    if (na.get(k) === nb.get(k)) continue
    out.push(`${k}\n      ${na.get(k) ?? '(missing)'}\n      ${nb.get(k) ?? '(missing)'}`)
    if (out.length >= max) break
  }
  return out
}
const sameDB = (a: DB, b: DB) => diffDB(a, b, 1).length === 0
function recIn(db: DB, key: string): Rec | undefined {
  const i = key.indexOf('|')
  return ((db as unknown as Record<string, Record<string, Rec>>)[key.slice(0, i)] ?? {})[key.slice(i + 1)]
}

/** The newest durable write of every record and field, and every durable deletion. */
class Oracle {
  fields = new Map<string, { s: number; r: string; who: string }>()
  recs = new Map<string, { u: number; d: boolean; who: string }>()
  deletes = new Map<string, { u: number; who: string }>()

  observe(name: string, r: Rec, who: string) {
    const key = `${name}|${r.id}`
    const br = this.recs.get(key)
    if (!br || r.u > br.u || (r.u === br.u && r.d && !br.d)) this.recs.set(key, { u: r.u, d: !!r.d, who })
    if (r.d && (this.deletes.get(key)?.u ?? -1) < r.u) this.deletes.set(key, { u: r.u, who })
    for (const k of fieldsOf(r)) {
      const s = stampOf(r, k)
      const rk = rank((r as unknown as Row)[k])
      const fk = `${key}|${k}`
      const b = this.fields.get(fk)
      if (!b || s > b.s || (s === b.s && rk > b.r)) this.fields.set(fk, { s, r: rk, who })
    }
  }

  observeDB(db: DB, who: string) {
    for (const name of COLLECTIONS) {
      const coll = (db[name] ?? {}) as Record<string, Rec>
      for (const id in coll) this.observe(name, coll[id], who)
    }
  }

  /** Durable writes the final database doesn't hold (it has something older). */
  lost(db: DB, max = 8): string[] {
    const out: string[] = []
    for (const [key, b] of this.recs) {
      const r = recIn(db, key)
      if (!r) out.push(`${key}: missing (last saved by ${b.who})`)
      else if (b.u > r.u || (b.u === r.u && b.d && !r.d)) out.push(`${key}: has u=${r.u} d=${!!r.d}, ${b.who} saved u=${b.u} d=${b.d}`)
      if (out.length >= max) return out
    }
    for (const [fk, b] of this.fields) {
      const j = fk.lastIndexOf('|')
      const r = recIn(db, fk.slice(0, j))
      if (!r) continue
      const k = fk.slice(j + 1)
      const s = stampOf(r, k)
      const rk = rank((r as unknown as Row)[k])
      const together = ['amt', 'cur', 'base', 'bc', 'total', 'expected', 'rates'].includes(k)
      if (b.s > s || (b.s === s && b.r > rk && !together)) out.push(`${fk}: has ${rk || 'nothing'} @${s}, ${b.who} saved ${b.r || 'nothing'} @${b.s}`)
      if (out.length >= max) return out
    }
    return out
  }
}

let oracle = new Oracle()
let observing = false
/** Every record any tab wrote (or set up): anything else at the end came from nowhere. */
const written = new Set<string>()
const findings: string[] = []

function observeStored(dev: Dev) {
  if (!observing) return
  const db = dev.kv.get('db') as DB | undefined
  if (db) oracle.observeDB(db, `${dev.name}/idb@${stepNo}`)
}

function observeJournal(dev: Dev, raw: string) {
  if (!observing) return
  const data = JSON.parse(raw) as { epoch: string; recs: [string, Rec][] }
  if (data.epoch !== ((dev.kv.get('dbe') as string | undefined) ?? '')) return
  for (const [key, rec] of data.recs) oracle.observe(key.slice(0, key.indexOf('|')), rec, `${dev.name}/journal@${stepNo}`)
}

let lastServer = ''
function observeServer() {
  const v = serverVersion()
  if (!observing || v === lastServer) return
  lastServer = v
  const db = serverDB()
  if (db) oracle.observeDB(db, `server@${stepNo}`)
}

function noteWrites(before: DB, after: DB) {
  if (before === after) return
  for (const name of COLLECTIONS) {
    const a = after[name] as Record<string, Rec>
    const b = before[name] as Record<string, Rec>
    if (a === b) continue
    for (const id in a) if (a[id] !== b[id]) written.add(`${name}|${id}`)
  }
}

// ---------------------------------------------------------------- what the user does

const NAMES = ['Food', 'Rent', 'Travel', 'Gifts', 'Books', 'Bills', 'Fun', 'Kids', 'Car', 'Pets']
const NOTES = ['lunch', 'groceries', 'bus', 'gift for mom', 'pharmacy', 'coffee']
const TARGETS: (() => Target)[] = [
  () => ({ kind: 'monthly', amount: (1 + R.int(50)) * 1000 }),
  () => ({ kind: 'topup', amount: (1 + R.int(50)) * 1000 }),
  () => ({ kind: 'goal', amount: (1 + R.int(500)) * 1000, by: addMonths('2026-10', R.int(12)) }),
]

function userAction(t: Tab): string {
  const S = t.S
  for (let tries = 0; tries < 8; tries++) {
    const db = S.getDB()
    const C = monthOf(S.today())
    const cats = live(db.cats)
    const active = cats.filter((c) => !c.archived)
    const groups = live(db.groups)
    const txns = live(db.txns)
    const accts = live(db.accounts)
    const base = S.settings().base
    const m = addMonths(C, R.int(4) - 2)
    const day = () => `${m}-${pad(1 + R.int(28))}`
    const amount = () => (1 + R.int(2000)) * 100
    const catOrRta = () => (R.chance(0.2) || !active.length ? RTA : R.pick(active).id)
    const name = () => `${R.pick(NAMES)} ${R.int(100)}`
    const u = (label: string, fn: () => unknown) => {
      S.undoable(label, fn)
      return label
    }
    const actions: [number, () => string | null][] = [
      [
        14,
        () => {
          const cat = catOrRta()
          const cur = R.chance(0.15) ? R.pick(['EUR', 'USD', 'TWD'].filter((c) => c !== base)) : base
          const a = cat === RTA ? amount() * 10 : -amount()
          return u('log', () =>
            S.addTxn({ date: day(), cat, amt: a, cur, note: R.chance(0.3) ? R.pick(NOTES) : undefined, acct: accts.length && R.chance(0.3) ? R.pick(accts).id : undefined }),
          )
        },
      ],
      [
        8,
        () => {
          if (!txns.length) return null
          const x = R.pick(txns)
          const patch: Parameters<Store['updateTxn']>[1] = {}
          for (let n = 1 + R.int(2); n > 0; n--) {
            const k = R.int(4)
            if (k === 0) patch.amt = x.amt < 0 ? -amount() : amount()
            else if (k === 1) patch.note = R.chance(0.4) ? '' : R.pick(NOTES)
            else if (k === 2 && x.kind !== 'move') patch.cat = catOrRta()
            else patch.date = day()
          }
          return u(`edit ${Object.keys(patch).join(',')}`, () => S.updateTxn(x.id, patch))
        },
      ],
      [4, () => (txns.length ? u('delete', () => S.deleteTxn(R.pick(txns).id)) : null)],
      [1, () => (txns.length > 2 ? u('delete 3', () => S.deleteTxns([R.pick(txns).id, R.pick(txns).id, R.pick(txns).id])) : null)],
      [7, () => (active.length ? u('assign', () => S.setAssigned(m, R.pick(active).id, R.int(100) * 1000)) : null)],
      [
        3,
        () => {
          const ends = [RTA, ...active.map((c) => c.id)]
          return ends.length > 1 ? u('move money', () => S.moveMoney(m, R.pick(ends), R.pick(ends), (1 + R.int(50)) * 1000)) : null
        },
      ],
      [
        2,
        () => {
          if (!accts.length) return null
          const bal: Record<string, number> = {}
          for (const a of accts) if (R.chance(0.7)) bal[a.id] = R.int(100_000) * 100
          const diffTo = R.chance(0.7) || !active.length ? RTA : R.pick(active).id
          return u('count money', () => S.recordCount({ date: S.today(), bal, rates: S.settings().rates, diffTo }))
        },
      ],
      [
        5,
        () => {
          const e = S.undo()
          return e ? `undo ${e.label}` : null
        },
      ],
      [1, () => (S.redo() ? 'redo' : null)],
      [1, () => (groups.length ? u('add category', () => S.addCategory(R.pick(groups).id, name(), R.chance(0.3) ? { target: R.pick(TARGETS)() } : {})) : null)],
      [
        2,
        () => {
          if (!cats.length) return null
          const c = R.pick(cats)
          const v = R.int(3)
          const next: Category = v === 0 ? { ...c, name: name() } : v === 1 ? { ...c, target: R.pick(TARGETS)() } : { ...c, note: c.note ? undefined : R.pick(NOTES) }
          return u('save category', () => S.saveCategory(next))
        },
      ],
      [
        1,
        () => {
          if (!cats.length) return null
          const c = R.pick(cats)
          const others = active.filter((x) => x.id !== c.id)
          if (S.categoryHasHistory(c.id) && others.length) {
            const into = R.pick(others).id
            return u('delete category into', () => S.deleteCategory(c.id, { into }))
          }
          return u('delete category', () => S.deleteCategory(c.id, { dropTxns: true }))
        },
      ],
      [1, () => (active.length ? u('archive', () => S.archiveCategory(R.pick(active).id, C, C)) : null)],
      [1, () => u('add account', () => S.addAccount(name(), R.chance(0.7) ? base : 'EUR'))],
      [
        2,
        () => {
          const tx = txns.filter((x) => !x.kind)
          if (!tx.length) return null
          const every = R.chance(0.2) ? null : R.pick(['month', 'year'] as const)
          return u(`repeat ${every}`, () => S.setRepeat(R.pick(tx).id, every))
        },
      ],
      [
        1,
        () => {
          const reps = live(db.repeats)
          if (!reps.length) return null
          const r = R.pick(reps)
          S.commit({ repeats: [{ ...r, after: `${addMonths(C, -1 - R.int(4))}-01` }] })
          return `log repeats ${S.logRepeats(S.today()).length}`
        },
      ],
      [1, () => u('note', () => S.setNote(m, R.chance(0.2) ? '' : `${R.pick(NOTES)} ${R.int(100)}`))],
      [
        1,
        () => {
          // a euro is worth NT$30 to NT$39, in whatever the budget is in
          const st = S.settings()
          const twd = st.base === 'TWD' ? 1 : st.rates.TWD
          if (st.base === 'EUR' || !twd) return null
          const eur = Number(((30 + R.int(10)) * twd).toPrecision(10))
          return u('rates', () => S.updateSettings({ rates: { ...st.rates, EUR: eur }, ratesAt: Date.now() }))
        },
      ],
      [
        0.8,
        () => {
          const next = R.pick(Object.keys(S.settings().rates).filter((c) => c !== base))
          if (!next) return null
          stats.changeBase++
          return u(`change base to ${next}`, () => S.changeBase(next))
        },
      ],
    ]
    const before = S.getDB()
    const label = R.weighted(actions)()
    if (label === null) continue
    noteWrites(before, S.getDB())
    return label
  }
  return 'nothing applied'
}

// ---------------------------------------------------------------- one run

const EMAIL = 'chaos@example.com'
let CODE = ''

function newDev(name: string, skew: number): Dev {
  const d = { name, kv: new Map(), queue: Promise.resolve(), ls: new Map(), tabs: [], skew, offline: false, flaky: 0, idb: 'ok', lsFull: false } as unknown as Dev
  d.unstall = new Promise<void>((r) => (d.release = r))
  devices.push(d)
  return d
}

function reset(seed: number) {
  R = new Rand(mulberry(seed))
  L = new Rand(mulberry(seed * 7919 + 17))
  B = new Rand(mulberry(seed * 104_729 + 31))
  F = new Rand(mulberry(seed * 15_485_863 + 7))
  devices.length = 0
  timers.clear()
  mail.length = 0
  objects.clear()
  tabNo = 0
  inflight = 0
  harness.length = 0
  log = []
  stepNo = 0
  oracle = new Oracle()
  observing = false
  written.clear()
  findings.length = 0
  lastServer = ''
  for (const k of Object.keys(stats) as (keyof typeof stats)[]) stats[k] = 0
  setClock(START)
  const dk = Buffer.from(Array.from({ length: 32 }, () => B.int(256)))
  CODE = 'dk1.' + dk.toString('base64')
  const hk = (info: string) => Buffer.from(hkdfSync('sha256', dk, Buffer.alloc(0), info, 32))
  vaultId = createHash('sha256').update(hk('mio/vault-id')).digest('hex')
  vaultKey = hk('mio/vault-key')
}

async function setup() {
  const names = ['phone', 'laptop', 'tablet'].slice(0, 2 + R.int(2))
  const [first, ...rest] = names.map((n, i) => newDev(n, i === 0 ? 0 : R.int(120_001) - 60_000))
  const a = (await openTab(first))!
  await act(a, async () => {
    a.S.updateSettings({ base: 'TWD', rates: { EUR: 35, USD: 32 }, extraCurrencies: ['EUR'], ready: 1 })
    a.S.seedCategories()
    a.S.addTxn({ date: `${monthOf(a.S.today())}-01`, cat: RTA, amt: 10_000_000, cur: 'TWD', kind: 'start', note: 'Starting balance' })
    a.S.addAccount('Bank', 'TWD')
    a.S.addAccount('Cash', 'TWD')
    a.S.clearUndo()
    await a.sync.enableSync(CODE, EMAIL)
  })
  if (R.chance(0.5)) await openTab(first)
  for (const d of rest) {
    const t1 = (await openTab(d))!
    if (d === rest[0] && R.chance(0.5)) await openTab(d)
    await act(t1, async () => {
      if (R.chance(0.5)) t1.S.seedCategories()
      expect(await t1.sync.join(CODE, EMAIL)).toBe('joined')
    })
    await deliverAll()
  }
  await advance(2000)
  for (const t of alive()) expect(t.sync.syncStatus().code, `${t.id} is signed in`).toBe(CODE)
  for (const t of alive()) noteWrites(emptyDB(), t.S.getDB())
  observing = true
  for (const d of devices) observeStored(d)
  observeServer()
}

function someTab(): Tab | undefined {
  const all = alive()
  return all.length ? R.pick(all) : undefined
}

async function reopen(d: Dev) {
  const t = await openTab(d)
  if (t) await deliverAll()
}

async function step() {
  const kind = R.weighted([
    [36, 'edit'],
    [7, 'sync'],
    [4, 'flush'],
    [3, 'pull'],
    [6, 'deliver'],
    [9, 'time'],
    [7, 'concurrent'],
    [4, 'kill'],
    [2, 'background'],
    [3, 'offline'],
    [3, 'flaky'],
    [2.5, 'idb'],
    [1, 'ls'],
    [2, 'clock'],
    [1, 'tabs'],
  ] as const)
  // faults pass after a while (a stretch offline, a bad connection, storage that recovers)
  for (const d of devices) {
    if (d.idb !== 'ok' && R.chance(0.08)) {
      note(`${d.name} IndexedDB recovers`)
      setIdb(d, 'ok')
    }
    if (d.offline && R.chance(0.08)) {
      d.offline = false
      note(`${d.name} back online`)
      for (const x of [...d.tabs]) dispatch(x, 'window', 'online')
      await settle()
    }
    if (d.flaky && R.chance(0.05)) d.flaky = 0
    if (d.lsFull && R.chance(0.05)) d.lsFull = false
  }
  // a device whose app couldn't open is opened again now and then
  for (const d of devices) if (!d.tabs.length && R.chance(0.3)) await reopen(d)
  const t = someTab()
  if (!t) return
  switch (kind) {
    case 'edit':
      note(`${t.id} ${await act(t, () => userAction(t))}`)
      break
    case 'sync':
      note(`${t.id} sync`)
      await act(t, () => void t.sync.syncNow())
      break
    case 'flush':
      note(`${t.id} flush`)
      await act(t, () => void t.S.persistNow())
      break
    case 'pull':
      note(`${t.id} pull`)
      await act(t, () => void t.S.pullNow())
      break
    case 'deliver':
      if (!mail.length) break
      note(`deliver (${mail.length})`)
      if (R.chance(0.5)) await deliverAll()
      else {
        deliverOne(R.int(mail.length))
        await settle()
      }
      break
    case 'time': {
      const ms = R.pick([100, 300, 1300, 5100, 11_000, 31_000, 61_000, 5 * 60_000])
      note(`time +${ms}ms`)
      await advance(ms)
      break
    }
    case 'concurrent': {
      // several things at once: edits land in the middle of saves, pulls and syncs
      const n = 2 + R.int(4)
      const what: string[] = []
      for (let k = 0; k < n; k++) {
        const x = someTab()!
        const delay = R.int(12)
        const job = R.weighted([
          [5, 'edit'],
          [2, 'flush'],
          [2, 'pull'],
          [3, 'sync'],
          [1, 'deliver'],
        ] as const)
        what.push(`${x.id}:${job}+${delay}`)
        inflight++; dbg.conc++
        void ctx.run(x, async () => {
          try {
            await lag(delay)
            if (x.dead) return
            if (job === 'edit') note(`  ${x.id} ${userAction(x)}`)
            else if (job === 'flush') void x.S.persistNow()
            else if (job === 'pull') void x.S.pullNow()
            else if (job === 'sync') void x.sync.syncNow()
            else if (mail.length) deliverOne(R.int(mail.length))
          } finally {
            inflight--; dbg.conc--
          }
        })
      }
      note(`concurrent ${what.join(' ')}`)
      await settle()
      break
    }
    case 'kill': {
      // the app is killed at a random moment: mid-sync, mid-save, right after an edit, or after pagehide
      const job = R.pick(['sync', 'edit+sync', 'flush', 'edit', 'pagehide'] as const)
      const after = R.int(40)
      note(`kill ${t.id} ${after} turns into ${job}`)
      stats.kills++
      inflight++; dbg.kill++
      void ctx.run(t, async () => {
        try {
          if (job === 'edit' || job === 'edit+sync') note(`  ${t.id} ${userAction(t)}`)
          if (job === 'sync' || job === 'edit+sync') void t.sync.syncNow()
          if (job === 'flush') void t.S.persistNow()
          if (job === 'pagehide') dispatch(t, 'window', 'pagehide')
        } finally {
          inflight--; dbg.kill--
        }
      })
      await lag(after)
      kill(t)
      await settle()
      if (R.chance(0.8)) await reopen(t.dev)
      break
    }
    case 'background': {
      note(`${t.id} to the background and back`)
      t.hidden = true
      dispatch(t, 'document', 'visibilitychange')
      await settle()
      await advance(R.pick([1000, 30_000, 120_000]))
      if (t.dead) break
      t.hidden = false
      dispatch(t, 'document', 'visibilitychange')
      await settle()
      break
    }
    case 'offline': {
      const d = t.dev
      d.offline = !d.offline
      if (d.offline) stats.offline++
      note(`${d.name} ${d.offline ? 'offline' : 'online'}`)
      for (const x of [...d.tabs]) dispatch(x, 'window', d.offline ? 'offline' : 'online')
      await settle()
      break
    }
    case 'flaky': {
      const d = t.dev
      d.flaky = R.pick([0, 0, 0.2, 0.5, 0.9])
      note(`${d.name} network ${d.flaky ? `fails ${d.flaky * 100}%` : 'fine'}`)
      break
    }
    case 'idb': {
      const d = t.dev
      const next: IdbFault = d.idb !== 'ok' ? 'ok' : R.chance(0.5) ? 'fail' : 'stall'
      if (next !== 'ok') stats.idbFaults++
      note(`${d.name} IndexedDB ${next}`)
      setIdb(d, next)
      await settle()
      break
    }
    case 'ls': {
      const d = t.dev
      d.lsFull = !d.lsFull
      note(`${d.name} localStorage ${d.lsFull ? 'full' : 'fine'}`)
      break
    }
    case 'clock': {
      const d = t.dev
      const by = R.pick([-86_400_000, -3_600_000, -300_000, -30_000, -1000, 60_000, 3_600_000])
      d.skew = Math.max(-2 * 86_400_000, Math.min(2 * 86_400_000, d.skew + by))
      stats.clockSteps++
      note(`${d.name} clock ${by > 0 ? '+' : ''}${by / 1000}s (off by ${d.skew / 1000}s)`)
      break
    }
    case 'tabs': {
      const d = t.dev
      if (d.tabs.length < 2) await openTab(d)
      else {
        note(`close ${t.id}`)
        dispatch(t, 'window', 'pagehide')
        await settle()
        kill(t)
      }
      break
    }
  }
  await advance(1 + R.int(40))
  observeServer()
}

function setIdb(d: Dev, next: IdbFault) {
  d.idb = next
  if (next !== 'stall') {
    d.release()
    d.unstall = new Promise<void>((r) => (d.release = r))
  }
}

function heal() {
  for (const d of devices) {
    d.flaky = 0
    d.lsFull = false
    setIdb(d, 'ok')
    const was = d.offline
    d.offline = false
    for (const t of [...d.tabs]) {
      if (was) dispatch(t, 'window', 'online')
      if (t.hidden) {
        t.hidden = false
        dispatch(t, 'document', 'visibilitychange')
      }
    }
  }
}

/** Every tab idle with nothing to send, saved here, holding what the server holds. */
function quiet(): string[] {
  const out: string[] = []
  const server = serverOpened()
  if (mail.length) out.push(`${mail.length} messages between tabs undelivered`)
  for (const t of alive()) {
    const s = t.sync.syncStatus()
    if (s.state !== 'idle' || s.dirty || s.error) out.push(`${t.id} sync ${s.state}${s.dirty ? ' dirty' : ''} ${s.error}`)
    if (t.persist.localSave() !== 'saved') out.push(`${t.id} not saving on the device`)
    if (server && !sameDB(t.S.getDB(), server)) out.push(`${t.id} differs from the server`)
  }
  if (!server) out.push('nothing on the server')
  return out
}

/** Records that duplicate another: a second repeat for one entry (each logs the same payment again). */
function duplicates(db: DB): string[] {
  const out: string[] = []
  const anchored = new Map<string, string[]>()
  for (const t of Object.values(db.txns)) {
    if (!t.rep || t.id.startsWith(`${t.rep}~`)) continue
    const r = db.repeats[t.rep]
    if (r && !r.d && !t.d) (anchored.get(t.id) ?? anchored.set(t.id, []).get(t.id)!).push(r.id)
  }
  const used = new Set([...anchored.values()].flat())
  for (const r of live(db.repeats)) {
    // a live repeat no entry points to keeps logging a payment beside the one that does
    const logs = Object.values(db.txns).some((t) => !t.d && t.rep === r.id)
    if (!used.has(r.id) && logs && live(db.repeats).some((o) => o.id !== r.id && o.from === r.from && o.cat === r.cat && o.amt === r.amt))
      out.push(`repeats|${r.id} duplicates another repeat of the same entry`)
  }
  return out
}

async function runSeed(seed: number): Promise<{ fails: string[]; fingerprint: string }> {
  reset(seed)
  const fails: string[] = []
  await setup()
  for (stepNo = 1; stepNo <= STEPS; stepNo++) await step()

  // ---- heal, then leave the app to its own timers
  stepNo = STEPS + 1
  note('heal')
  heal()
  for (const d of devices) if (!d.tabs.length) await reopen(d)
  let waited = 0
  let left: string[] = []
  for (; waited <= 20 * 60_000; waited += 5000) {
    await deliverAll()
    left = quiet()
    if (!left.length) break
    await advance(5000)
    observeServer()
  }
  note(`quiet after ${waited / 1000}s`)
  if (left.length) fails.push(`stuck 20 minutes after healing: ${left.slice(0, 6).join('; ')}`)

  // ---- a new edit still reaches every device
  const t0 = alive()[0]
  let probe = ''
  await act(t0, () => {
    const before = t0.S.getDB()
    probe = t0.S.addTxn({ date: t0.S.today(), cat: RTA, amt: 100, cur: t0.S.settings().base, note: 'probe' }).id
    noteWrites(before, t0.S.getDB())
  })
  let reached = false
  for (let ms = 0; ms <= 5 * 60_000 && !reached; ms += 5000) {
    await advance(5000)
    await deliverAll()
    reached = alive().every((t) => t.S.getDB().txns[probe] && !t.sync.syncStatus().dirty)
  }
  if (!reached) fails.push(`an edit after healing didn't reach every tab in 5 minutes`)
  observeServer()

  // ---- the end state
  const tabs = alive()
  const ref = tabs[0].S.getDB()
  const server = serverOpened()!
  for (const t of tabs.slice(1)) for (const d of diffDB(ref, t.S.getDB())) fails.push(`${tabs[0].id} vs ${t.id}: ${d}`)
  for (const d of diffDB(ref, server)) fails.push(`${tabs[0].id} vs server: ${d}`)
  for (const dev of devices) for (const d of diffDB(ref, repair(dev.kv.get('db') as DB), 3)) fails.push(`${tabs[0].id} vs ${dev.name}'s IndexedDB: ${d}`)
  // nothing saved anywhere is lost
  for (const l of oracle.lost(ref)) fails.push(`lost: ${l}`)
  // nothing deleted comes back unless written after the delete
  for (const [key, del] of oracle.deletes) {
    const r = recIn(ref, key)
    if (r && !r.d && r.u <= del.u) fails.push(`${key} came back (u=${r.u}) after ${del.who} deleted it at ${del.u}`)
  }
  // nothing from nowhere, nothing twice
  for (const name of COLLECTIONS) for (const id in ref[name] as Record<string, Rec>) if (!written.has(`${name}|${id}`)) fails.push(`${name}|${id} was never written by any tab`)
  for (const d of duplicates(ref)) fails.push(d)
  // every entry's base amount is in the budget's currency (not in one it had before a change of currency)
  const st = settingsOf(ref)
  for (const x of live(ref.txns)) {
    // Income and corrections are left out: a change of currency puts what the plan's sums moved by on the latest of them.
    if (x.kind || x.cat === RTA || Math.abs(x.amt) < 1000) continue
    const want = convert(x.amt, x.cur, st.base, st.rates, st.base)
    const ratio = x.base / want
    if (!(ratio > 0.5 && ratio < 2)) fails.push(`txns|${x.id}: ${x.amt} ${x.cur} counts as ${x.base} ${st.base} (about ${want} expected)`)
  }
  // and whatever names the currency its amounts are in names the budget's
  for (const name of ['txns', 'assigns', 'counts'] as const) {
    for (const x of live(ref[name] as Record<string, Rec & { bc?: string }>)) if (x.bc && x.bc !== st.base) fails.push(`${name}|${x.id}: in ${x.bc}, the budget is in ${st.base}`)
  }
  for (const c of live(ref.cats)) if (c.target?.bc && c.target.bc !== st.base) fails.push(`cats|${c.id}: target in ${c.target.bc}, the budget is in ${st.base}`)
  // the money
  try {
    check(ref, `seed ${seed}`)
  } catch (e) {
    fails.push(`money: ${(e as Error).message.split('\n')[0]}`)
  }
  // a fresh tab on each device starts from the same
  for (const dev of devices) {
    const t = await openTab(dev)
    if (!t) fails.push(`a fresh tab on ${dev.name} couldn't open`)
    else for (const d of diffDB(ref, t.S.getDB(), 3)) fails.push(`fresh tab on ${dev.name}: ${d}`)
  }
  for (const h of new Set(harness)) fails.push(`harness: ${h}`)
  for (const f of new Set(findings)) fails.push(f)
  const fingerprint = createHash('sha256')
    .update([...normDB(ref).values()].join('\n') + log.join('\n'))
    .digest('hex')
    .slice(0, 16)
  for (const t of alive()) kill(t)
  timers.clear()
  return { fails, fingerprint }
}

// ---------------------------------------------------------------- tests

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START })
  const fakeNow = Date.now.bind(Date)
  Date.now = () => fakeNow() + (ctx.getStore()?.dev.skew ?? 0)
  vi.stubGlobal('navigator', fakeNavigator)
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('document', fakeDocument)
  vi.stubGlobal('indexedDB', {})
  vi.stubGlobal('fetch', server)
  vi.stubGlobal('localStorage', fakeLocalStorage)
  vi.stubGlobal('BroadcastChannel', FakeChannel)
  vi.stubGlobal('CompressionStream', zipStream(gzipSync))
  vi.stubGlobal('DecompressionStream', zipStream(gunzipSync))
  vi.stubGlobal('crypto', fakeCrypto)
  vi.stubGlobal('setTimeout', fakeTimers.setTimeout)
  vi.stubGlobal('clearTimeout', fakeTimers.clearTimeout)
  vi.stubGlobal('setInterval', fakeTimers.setInterval)
  vi.stubGlobal('clearInterval', fakeTimers.clearInterval)
  AbortSignal.timeout = timeoutSignal
})

afterAll(() => {
  AbortSignal.timeout = real.abortTimeout
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('chaos: devices and tabs syncing through failing networks, storage, clocks and kills', () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}`, async () => {
      const { fails } = await runSeed(seed)
      if (fails.length || LOG) console.log(`seed ${seed}: ${JSON.stringify(stats)}`)
      if (fails.length) console.log(`seed ${seed}, last steps:\n${log.slice(-80).join('\n')}`)
      expect(fails).toEqual([])
    }, 300_000)
  }

  it('replays a seed exactly', async () => {
    const a = await runSeed(SEEDS[0])
    const b = await runSeed(SEEDS[0])
    expect(b.fingerprint).toBe(a.fingerprint)
  }, 300_000)
})

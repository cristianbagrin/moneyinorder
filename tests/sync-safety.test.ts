import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { bucket, objects } from './fake-r2'

// Sync when things go wrong: a snapshot without a revision, a save on this device that never finishes, a clock
// that steps back, the app closed between joining a budget and storing it, a vault that moved.

const env = vi.hoisted(() => ({
  kv: new Map<string, unknown>(),
  requests: [] as { method: string; status: number }[],
  override: null as null | ((method: string) => Response | null),
  /** reads of IndexedDB fail (a lost connection) */
  failReads: false,
}))
vi.mock('idb-keyval', () => ({
  get: async (k: string) => {
    if (env.failReads) throw new DOMException('Connection to Indexed Database server lost', 'UnknownError')
    return env.kv.get(k)
  },
  set: async (k: string, v: unknown) => void env.kv.set(k, structuredClone(v)),
  update: async (k: string, f: (v: unknown) => unknown) => void env.kv.set(k, structuredClone(f(env.kv.get(k)))),
}))

type Device = { kv: Map<string, unknown>; sync: typeof import('../src/lib/sync'); S: typeof import('../src/lib/store') }
async function device(): Promise<Device> {
  vi.resetModules()
  const kv = new Map<string, unknown>()
  env.kv = kv
  return { kv, sync: await import('../src/lib/sync'), S: await import('../src/lib/store') }
}
const CODE = 'ABCDE-FGHJK-MNPQR-STUVW'
/**
 * With fake timers: move fake time on in small steps, letting real work (crypto) finish between them, until `done`
 * holds or `ms` of fake time have passed. Returns the fake time it took.
 */
async function until(done: () => boolean, ms: number): Promise<number> {
  let t = 0
  for (; t < ms && !done(); t += 100) {
    await new Promise((r) => realTimeout(r, 10))
    if (done()) break
    await vi.advanceTimersByTimeAsync(100)
  }
  return t
}
const realTimeout = globalThis.setTimeout

beforeAll(async () => {
  const { vault } = await import('../worker/vault')
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true })
  Object.assign(globalThis, {
    window: new EventTarget(),
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    BroadcastChannel: undefined,
  })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const id = url.split('/').pop()!
    const method = init.method ?? 'GET'
    const res =
      env.override?.(method) ??
      (await vault(new Request('http://local' + url, { method, headers: init.headers, body: init.body }), id, bucket))
    env.requests.push({ method, status: res.status })
    return res
  })
})
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-01T10:00:00Z'))
  objects.clear()
  env.requests.length = 0
  env.override = null
  env.failReads = false
})
afterEach(() => {
  vi.useRealTimers()
})

describe('sync safety', () => {
  it('writes over a snapshot stored without a revision', async () => {
    const a = await device()
    await a.sync.enableSync(CODE)
    const key = [...objects.keys()].find((k) => k.startsWith('vaults/'))!
    objects.get(key)!.customMetadata = {}
    a.S.addGroup('X')
    vi.setSystemTime(Date.now() + 60_000)
    await a.sync.syncNow()
    expect(a.sync.syncStatus()).toMatchObject({ state: 'idle', dirty: false })
    expect(env.requests.some((r) => r.status === 428)).toBe(false)
    expect(objects.get(key)!.customMetadata.rev).toBeTruthy()
  })

  it('says the server refused a change, not that it was unreachable', async () => {
    const a = await device()
    await a.sync.enableSync(CODE)
    env.override = (m) => (m === 'PUT' || m === 'POST' ? new Response('Too big', { status: 413 }) : null)
    a.S.addGroup('X')
    vi.setSystemTime(Date.now() + 60_000)
    await a.sync.syncNow()
    expect(a.sync.syncStatus().state).toBe('error')
    expect(a.sync.syncStatus().error).toMatch(/^The sync server refused the change/)
  })

  it('says the server is busy on 429, and waits a minute before trying again', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const a = await device()
    await a.sync.enableSync(CODE)
    env.override = (m) => (m === 'PUT' || m === 'POST' ? new Response('Slow down', { status: 429 }) : null)
    a.S.addGroup('X')
    vi.setSystemTime(Date.now() + 60_000)
    await a.sync.syncNow()
    expect(a.sync.syncStatus()).toMatchObject({ state: 'error', error: 'Too many tries. Try again in a minute' })
    const n = env.requests.length
    await vi.advanceTimersByTimeAsync(59_000)
    expect(env.requests.length).toBe(n)
    env.override = null
    await until(() => a.sync.syncStatus().state === 'idle', 20_000)
    expect(a.sync.syncStatus()).toMatchObject({ state: 'idle', dirty: false })
  })

  it('a save on this device that never finishes ends in an error, and later syncs still run', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const a = await device()
    a.S.addGroup('From A')
    await a.sync.enableSync(CODE)
    const b = await device()
    let flushing = false
    b.S.setPersistence({ save() {}, flush: () => ((flushing = true), new Promise<void>(() => {})) })
    let finished = false
    const first = b.sync.enableSync(CODE).then(() => void (finished = true))
    // Real work (crypto) runs until the sync reaches the save: wait for it without moving fake time.
    await vi.waitUntil(() => flushing, { timeout: 4000 })
    // The save never finishes: the sync gives up on it after 10 seconds.
    expect(await until(() => finished, 12_000)).toBeLessThanOrEqual(10_500)
    await first
    expect(b.sync.syncStatus().state).toBe('error')
    expect(b.sync.syncStatus().error).toMatch(/^Couldn’t save on this device/)
    const n = env.requests.length
    void b.sync.syncNow()
    await until(() => env.requests.length > n, 5000)
    expect(env.requests.length).toBeGreaterThan(n)
  })

  it('after the clock steps back, an edit still reaches the server', async () => {
    const a = await device()
    await a.sync.enableSync(CODE)
    const T = Date.now()
    vi.setSystemTime(T + 86_400_000)
    a.S.addGroup('first')
    vi.setSystemTime(T + 86_400_000 + 5 * 60_000)
    await a.sync.syncNow()
    vi.setSystemTime(T + 10 * 60_000)
    const g = a.S.addGroup('second')
    await a.sync.syncNow()
    const b = await device()
    await b.sync.enableSync(CODE)
    expect(b.S.getDB().groups[g.id]?.name).toBe('second')
  })

  it('stores a joined budget before the sync state that names it', async () => {
    const a = await device()
    a.S.addGroup('From A')
    await a.sync.enableSync(CODE)
    const b = await device()
    let epoch = 'old'
    const order: string[] = []
    b.S.setPersistence({
      save() {},
      flush: async () => void order.push(b.kv.has('sync') ? 'budget after sync state' : 'budget'),
      replace() {
        epoch = 'new'
      },
      epoch: () => epoch,
    })
    const res = await b.sync.pullVault((await b.sync.derive(CODE)).id)
    await b.sync.adopt(CODE, undefined, await res.json())
    expect(order[0]).toBe('budget')
  })

  it('joins again when the app was closed between storing the sync state and the budget', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const a = await device()
    const g = a.S.addGroup('From A')
    await a.sync.enableSync(CODE)
    const b = await device()
    let epoch = 'old'
    b.S.setPersistence({ save() {}, flush: async () => {}, replace: () => void (epoch = 'joined'), epoch: () => epoch })
    const res = await b.sync.pullVault((await b.sync.derive(CODE)).id)
    await b.sync.adopt(CODE, undefined, await res.json())
    const savedCfg = structuredClone(b.kv.get('sync'))
    // Reload: IndexedDB still holds the old budget, under its old epoch, but the sync state names the joined one.
    const b2 = await device()
    b2.kv.set('sync', savedCfg)
    let epoch2 = 'old'
    b2.S.setPersistence({ save() {}, flush: async () => {}, replace: () => void (epoch2 = 'healed'), epoch: () => epoch2 })
    b2.S.addGroup('Old budget')
    const init = b2.sync.initSync()
    // Past the pause in which another tab could have stored the budget.
    await until(() => epoch2 === 'healed', 20_000)
    await init
    expect(epoch2).toBe('healed')
    expect(epoch2).toBe('healed')
    expect(b2.S.getDB().groups[g.id]).toBeTruthy()
    const mine = b2.S.addGroup('Edit on B')
    vi.setSystemTime(Date.now() + 60_000)
    await b2.sync.syncNow()
    expect(b2.sync.syncStatus()).toMatchObject({ state: 'idle', dirty: false })
    vi.setSystemTime(Date.now() + 60_000)
    env.kv = a.kv // back on device A
    await a.sync.syncNow()
    expect(a.S.getDB().groups[mine.id]).toBeTruthy()
  })

  it('joins again on a later sync when joining at startup failed', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const a = await device()
    const g = a.S.addGroup('From A')
    await a.sync.enableSync(CODE)
    const b = await device()
    let epoch = 'old'
    b.S.setPersistence({ save() {}, flush: async () => {}, replace: () => void (epoch = 'joined'), epoch: () => epoch })
    const res = await b.sync.pullVault((await b.sync.derive(CODE)).id)
    await b.sync.adopt(CODE, undefined, await res.json())
    const savedCfg = structuredClone(b.kv.get('sync'))
    const b2 = await device()
    b2.kv.set('sync', savedCfg)
    let epoch2 = 'old'
    b2.S.setPersistence({ save() {}, flush: async () => {}, replace: () => void (epoch2 = 'healed'), epoch: () => epoch2 })
    env.override = () => new Response(null, { status: 503 }) // the server can't be reached at startup
    let started = false
    const init = b2.sync.initSync().then(() => void (started = true))
    await until(() => started, 20_000)
    await init
    expect(epoch2).toBe('old')
    env.override = null
    const later = b2.sync.syncNow()
    await until(() => epoch2 === 'healed', 20_000)
    await later
    expect(b2.S.getDB().groups[g.id]).toBeTruthy()
    expect(b2.sync.syncStatus().state).toBe('idle')
  })

  it('a failed read of the stored sync state leaves sync on, and the edit still reaches the server', async () => {
    const a = await device()
    await a.sync.enableSync(CODE)
    env.failReads = true
    const g = a.S.addGroup('While IndexedDB fails')
    vi.setSystemTime(Date.now() + 60_000)
    await a.sync.syncNow()
    expect(a.sync.syncStatus().code).toBe(CODE)
    expect(a.sync.syncStatus()).toMatchObject({ state: 'idle', dirty: false })
    env.failReads = false
    const b = await device()
    await b.sync.enableSync(CODE)
    expect(b.S.getDB().groups[g.id]?.name).toBe('While IndexedDB fails')
  })

  it('a moved vault that refuses writes shows an error instead of retrying quietly', async () => {
    const a = await device()
    await a.sync.enableSync(CODE)
    const id = (await a.sync.derive(CODE)).id
    objects.set(`moved/${id}`, { data: '{}', customMetadata: {}, etag: 'm' })
    a.S.addGroup('X')
    vi.setSystemTime(Date.now() + 60_000)
    await a.sync.syncNow()
    expect(a.sync.syncStatus().state).toBe('error')
    expect(a.sync.syncStatus().error).toMatch(/moved/)
    expect(env.requests.filter((r) => r.status === 410).length).toBe(1)
  })
})

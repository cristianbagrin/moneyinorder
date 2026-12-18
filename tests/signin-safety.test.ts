import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import worker, { type Env } from '../worker/index'
import { emptyDB, type DB, type Txn } from '../src/lib/types'
import { accounts, accountService, ACCOUNT_API, makeAccount } from './fake-account'
import { bucket, countUnder, objects } from './fake-r2'

// Sign-in safety: the ways a sign-in could mix two budgets, retire an old budget into a key nobody holds, or turn a
// typo into the account's password. Devices (each its own copy of the app's modules and IndexedDB) against the real
// Worker over an in-memory R2 bucket and a stand-in for the account service, as in signin.test.ts.

vi.setConfig({ testTimeout: 60_000 })

const env = vi.hoisted(() => ({ kv: new Map<string, unknown>() }))
vi.mock('idb-keyval', () => ({
  get: async (k: string) => structuredClone(env.kv.get(k)),
  set: async (k: string, v: unknown) => void env.kv.set(k, structuredClone(v)),
  update: async (k: string, f: (v: unknown) => unknown) => void env.kv.set(k, structuredClone(f(structuredClone(env.kv.get(k))))),
}))

const ok = { limit: async () => ({ success: true }) }
const workerEnv: Env = { ASSETS: { fetch: async () => new Response('') }, DATA: bucket, VAULT_RATE_LIMITER: ok, ACCOUNT_RATE_LIMITER: ok }

type Device = {
  kv: Map<string, unknown>
  S: typeof import('../src/lib/store')
  sync: typeof import('../src/lib/sync')
  signin: typeof import('../src/lib/signin')
  keys: typeof import('../src/lib/keys')
}

async function device(db?: DB): Promise<Device> {
  vi.resetModules()
  const kv = new Map<string, unknown>()
  env.kv = kv
  const d = {
    kv,
    S: await import('../src/lib/store'),
    sync: await import('../src/lib/sync'),
    signin: await import('../src/lib/signin'),
    keys: await import('../src/lib/keys'),
  }
  ;(await import('../src/lib/account')).setAccountApi(ACCOUNT_API)
  if (db) d.S.replaceDB(db)
  return d
}

/** Run something as this device. */
async function on<T>(d: Device, fn: () => Promise<T> | T): Promise<T> {
  env.kv = d.kv
  vi.setSystemTime(Date.now() + 60_000)
  return fn()
}

function txn(id: string, cat: string): Txn {
  return { id, u: Date.now(), date: '2026-10-01', cat, amt: -100, cur: 'TWD', base: -100 }
}

function budget(tag: string): DB {
  const db = emptyDB()
  db.groups[`g${tag}`] = { id: `g${tag}`, u: 1, name: 'Every day', order: 0 }
  db.cats[`c${tag}`] = { id: `c${tag}`, u: 1, name: 'Living', group: `g${tag}`, order: 0 }
  db.txns[`t${tag}`] = { ...txn(`t${tag}`, `c${tag}`), u: 1 }
  return db
}

const ids = (db: DB) => Object.keys(db.txns).sort()
const keyring = (email: string) => {
  const item = accounts.get(email)?.items.get('@mio/keyring')
  return item?.v ? JSON.parse(item.v) : null
}

beforeAll(() => {
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true })
  Object.assign(globalThis, {
    // Every device listens on the one window and document; these tests never fire their events.
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' },
    BroadcastChannel: undefined,
  })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (url.startsWith(ACCOUNT_API)) return accountService(url, init)
    return worker.fetch(new Request('http://local' + url, init), workerEnv)
  })
})

// Every device here is a fresh copy of the modules sharing one process, so a sync one test leaves scheduled
// would fire during the next test, with that test's device storage. Real devices never share like this.
const realSetTimeout = globalThis.setTimeout
const scheduled = new Set<ReturnType<typeof setTimeout>>()
globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
  const t = realSetTimeout(() => {
    scheduled.delete(t)
    fn(...a)
  }, ms)
  scheduled.add(t)
  return t
}) as typeof setTimeout
afterEach(() => {
  for (const t of scheduled) clearTimeout(t)
  scheduled.clear()
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  objects.clear()
  accounts.clear()
})

async function oldAccount(d: Device, email: string, password: string) {
  await on(d, async () => {
    const secret = await d.sync.legacySecret(email, password)
    await fetch(await d.sync.legacyEmailUrl(email), { method: 'PUT' })
    await d.sync.enableSync(secret, email)
  })
}

/** An old account's vault as the server holds it: its budget, and the key its note points at (if it moved). */
async function oldVault(d: Device, email: string, password: string) {
  return on(d, async () => {
    const secret = await d.sync.legacySecret(email, password)
    const k = await d.sync.derive(secret)
    const res = await d.sync.pullVault(k.id)
    if (res.status !== 200) return { db: null, moved: null }
    const reply = (await res.json()) as import('../src/lib/sync').VaultReply
    return {
      db: await d.sync.openReply(reply, k.key),
      moved: reply.moved ? d.keys.codeOf((await d.keys.openMoved(reply.moved, secret))!) : null,
    }
  })
}

/** The data key the account's keyring names, as this device's sync code would read. */
const keyringCode = (d: Device) => on(d, () => d.sync.syncStatus().code)

/** Run `during` once, right after the first request `when` picks has been answered. */
function hook(when: (url: string, init: RequestInit) => boolean, during: () => Promise<void>) {
  const real = globalThis.fetch
  let fired = false
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const res = await real(url, init)
    if (!fired && when(url, init)) {
      fired = true
      const kv = env.kv
      await during()
      env.kv = kv
    }
    return res
  })
  return () => vi.stubGlobal('fetch', real)
}

const isNewVault = (url: string, init: RequestInit) =>
  url.startsWith('/api/vault/') && init.method === 'PUT' && new Headers(init.headers).get('X-Base-Rev') === 'new'

describe('a typo on a device still signed in to an old account', () => {
  it('never becomes the shared account’s password', async () => {
    const phone = await device(budget('P'))
    await oldAccount(phone, 'old@example.com', 'old password')
    const step = await on(phone, () => phone.signin.signIn('old@example.com', 'old passwrod'))
    expect(step).toEqual({ kind: 'fail', message: 'That email and password don’t match', confirm: 'new-password' })
    expect(accounts.has('old@example.com')).toBe(false)
    expect((await oldVault(phone, 'old@example.com', 'old password')).moved).toBeNull()
    // The real old password still moves the budget, and becomes the account's.
    const tablet = await device()
    expect((await on(tablet, () => tablet.signin.signIn('old@example.com', 'old password'))).kind).toBe('done')
    expect(accounts.get('old@example.com')!.password).toBe('old password')
    expect(ids(tablet.S.getDB())).toEqual(['tP'])
  })

  it('becomes the account’s password only when typed again', async () => {
    const phone = await device(budget('P'))
    await oldAccount(phone, 'old@example.com', 'old password')
    expect((await on(phone, () => phone.signin.signIn('old@example.com', 'new password'))).kind).toBe('fail')
    expect(await on(phone, () => phone.signin.withNewPassword('new passwort'))).toEqual({ kind: 'fail', message: 'The passwords don’t match' })
    expect(accounts.has('old@example.com')).toBe(false)
    expect((await on(phone, () => phone.signin.withNewPassword('new password'))).kind).toBe('done')
    expect(accounts.get('old@example.com')!.password).toBe('new password')
    expect(ids(phone.S.getDB())).toEqual(['tP'])
    expect((await oldVault(phone, 'old@example.com', 'old password')).moved).toBe(await keyringCode(phone))
  })

  it('with a shared account under another password, typed again, is still wrong', async () => {
    const phone = await device(budget('P'))
    await oldAccount(phone, 'old@example.com', 'old password')
    makeAccount('old@example.com', 'brain password')
    expect((await on(phone, () => phone.signin.signIn('old@example.com', 'brain passwrod'))).kind).toBe('fail')
    expect((await on(phone, () => phone.signin.withNewPassword('brain passwrod'))).kind).toBe('fail')
    expect(accounts.get('old@example.com')!.password).toBe('brain password')
  })
})

describe('a device still on an old account, and the account’s budget', () => {
  it('asks before taking a budget started without the old one, and keeps the old one whole', async () => {
    const phone = await device(budget('P'))
    await oldAccount(phone, 'old@example.com', 'old password')
    makeAccount('old@example.com', 'brain password')
    const other = await device(budget('O'))
    expect(await on(other, () => other.signin.signIn('old@example.com', 'brain password'))).toEqual({ kind: 'old-password' })
    expect((await on(other, () => other.signin.withOldPassword(null))).kind).toBe('done')
    // An edit on the phone not uploaded yet.
    await on(phone, () => phone.S.commit({ txns: [txn('tUnsent', 'cP')] }))

    const asked: (string | undefined)[] = []
    const no = await on(phone, () => phone.signin.signIn('old@example.com', 'brain password', { replace: (why) => (asked.push(why), false) }))
    expect(no).toEqual({ kind: 'cancelled' })
    expect(asked).toEqual(['unrelated'])
    expect(ids(phone.S.getDB())).toEqual(['tP', 'tUnsent'])

    const yes = await on(phone, () => phone.signin.signIn('old@example.com', 'brain password', { replace: (why) => (asked.push(why), true) }))
    expect(yes.kind).toBe('done')
    expect(ids(phone.S.getDB())).toEqual(['tO'])
    await on(other, () => other.sync.syncNow())
    expect(ids(other.S.getDB())).toEqual(['tO'])
    // The old budget stays where it was, with the edit that was never uploaded.
    const old = await oldVault(phone, 'old@example.com', 'old password')
    expect(old.moved).toBeNull()
    expect(ids(old.db!)).toEqual(['tP', 'tUnsent'])
  })

  it('merges in without asking when its budget is the one that moved', async () => {
    const phone = await device(budget('P'))
    await oldAccount(phone, 'old@example.com', 'old password')
    const laptop = await device()
    await on(laptop, async () => laptop.sync.join(await laptop.sync.legacySecret('old@example.com', 'old password'), 'old@example.com'))
    expect((await on(phone, () => phone.signin.signIn('old@example.com', 'old password'))).kind).toBe('done')
    await on(laptop, () => laptop.S.commit({ txns: [txn('tLaptop', 'cP')] }))
    let asked = 0
    const step = await on(laptop, () => laptop.signin.signIn('old@example.com', 'old password', { replace: () => (asked++, false) }))
    expect(step.kind).toBe('done')
    expect(asked).toBe(0)
    expect(await keyringCode(laptop)).toBe(await keyringCode(phone))
    expect(ids(laptop.S.getDB())).toEqual(['tLaptop', 'tP'])
  })

  it('finishes a move whose note never landed at the next sign-in', async () => {
    const phone = await device(budget('P'))
    await oldAccount(phone, 'old@example.com', 'old password')
    const laptop = await device()
    await on(laptop, async () => laptop.sync.join(await laptop.sync.legacySecret('old@example.com', 'old password'), 'old@example.com'))
    const real = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) =>
      url.endsWith('/moved') && init.method === 'PUT' ? new Response('', { status: 503 }) : real(url, init),
    )
    try {
      expect((await on(phone, () => phone.signin.signIn('old@example.com', 'old password'))).kind).toBe('fail')
    } finally {
      vi.stubGlobal('fetch', real)
    }
    expect(keyring('old@example.com')).not.toBeNull()
    expect(countUnder('moved/')).toBe(0)
    let asked = 0
    expect((await on(phone, () => phone.signin.signIn('old@example.com', 'old password', { replace: () => (asked++, false) }))).kind).toBe('done')
    expect(asked).toBe(0)
    expect((await oldVault(phone, 'old@example.com', 'old password')).moved).toBe(await keyringCode(phone))
    // The account's other old devices follow it there.
    await on(laptop, async () => {
      await laptop.sync.syncNow()
      await laptop.sync.syncNow()
    })
    expect(await keyringCode(laptop)).toBe(await keyringCode(phone))
  })
})

describe('a keyring made by another device while a move runs', () => {
  it('leaves the old vault as it is instead of retiring it into a key no keyring holds', async () => {
    const phone = await device(budget('P'))
    await oldAccount(phone, 'old@example.com', 'old password')
    const laptop = await device()
    await on(laptop, async () => laptop.sync.join(await laptop.sync.legacySecret('old@example.com', 'old password'), 'old@example.com'))
    makeAccount('old@example.com', 'brain password')
    const x = await device(budget('X'))
    expect(await on(phone, () => phone.signin.signIn('old@example.com', 'old password'))).toEqual({ kind: 'account-password' })
    // Right after the phone uploads the moved budget, another device goes on without the old budget.
    const undo = hook(
      (url, init) => env.kv === phone.kv && isNewVault(url, init),
      async () => {
        env.kv = x.kv
        expect(await x.signin.signIn('old@example.com', 'brain password')).toEqual({ kind: 'old-password' })
        expect((await x.signin.withOldPassword(null)).kind).toBe('done')
      },
    )
    const asked: (string | undefined)[] = []
    let step
    try {
      step = await on(phone, () => phone.signin.withAccountPassword('brain password'))
    } finally {
      undo()
    }
    expect(step!.kind).toBe('done')
    // No note: the old devices keep their budget, and the copy made for the move is gone.
    expect(countUnder('moved/')).toBe(0)
    expect(countUnder('vaults/')).toBe(2)
    expect(await keyringCode(phone)).toBe(await keyringCode(x))
    expect(ids(phone.S.getDB())).toEqual(['tX'])
    expect(ids((await oldVault(phone, 'old@example.com', 'old password')).db!)).toEqual(['tP'])

    // The laptop, still on the old account, keeps syncing there; signing in, it is asked.
    await on(laptop, async () => {
      laptop.S.commit({ txns: [txn('tLaptop', 'cP')] })
      await laptop.sync.syncNow()
    })
    expect(laptop.sync.syncStatus().legacy).toBe(true)
    expect(ids((await oldVault(laptop, 'old@example.com', 'old password')).db!)).toEqual(['tLaptop', 'tP'])
    const ls = await on(laptop, () => laptop.signin.signIn('old@example.com', 'brain password', { replace: (why) => (asked.push(why), true) }))
    expect(ls.kind).toBe('done')
    expect(asked).toEqual(['unrelated'])
    expect(ids(laptop.S.getDB())).toEqual(['tX'])
  })
})

describe('the first device of an account', () => {
  it('writes the keyring only once its budget is uploaded', async () => {
    const a = await device(budget('A'))
    const real = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.startsWith('/api/vault/') && (init.method === 'PUT' || init.method === 'POST')) throw new TypeError('Failed to fetch')
      return real(url, init)
    })
    let st
    try {
      st = await on(a, () => a.signin.signIn('ana@example.com', 'first password', { create: true }))
    } finally {
      vi.stubGlobal('fetch', real)
    }
    expect(st.kind).toBe('fail')
    expect(keyring('ana@example.com')).toBeNull()
    // Another device's budget starts the account; the first, trying again, is asked before taking it.
    const b = await device(budget('B'))
    expect((await on(b, () => b.signin.signIn('ana@example.com', 'first password'))).kind).toBe('done')
    let asked = 0
    expect(await on(a, () => a.signin.signIn('ana@example.com', 'first password', { replace: () => (asked++, false) }))).toEqual({ kind: 'cancelled' })
    expect(asked).toBe(1)
    await on(b, () => b.sync.syncNow())
    expect(ids(b.S.getDB())).toEqual(['tB'])
    expect(ids(a.S.getDB())).toEqual(['tA'])
  })

  it('two devices starting at the same moment: one budget, and the other asks', async () => {
    const a = await device(budget('A'))
    const b = await device(budget('B'))
    makeAccount('ana@example.com', 'first password')
    const undo = hook(
      (url, init) => env.kv === a.kv && isNewVault(url, init),
      async () => {
        env.kv = b.kv
        expect((await b.signin.signIn('ana@example.com', 'first password')).kind).toBe('done')
      },
    )
    let asked = 0
    let st
    try {
      st = await on(a, () => a.signin.signIn('ana@example.com', 'first password', { replace: () => (asked++, true) }))
    } finally {
      undo()
    }
    expect(st!.kind).toBe('done')
    expect(asked).toBe(1)
    expect(countUnder('vaults/')).toBe(1)
    expect(await keyringCode(a)).toBe(await keyringCode(b))
    expect(ids(a.S.getDB())).toEqual(['tB'])
  })

  it('a keyring written whose read-back failed keeps its budget', async () => {
    const a = await device(budget('A'))
    makeAccount('ana@example.com', 'first password')
    const real = globalThis.fetch
    let written = false
    let failed = false
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.startsWith(ACCOUNT_API) && url.endsWith('/sync') && typeof init.body === 'string') {
        const body = JSON.parse(init.body) as { changes?: { k: string }[] }
        if (written && !failed && !body.changes?.length) {
          failed = true
          throw new TypeError('Failed to fetch')
        }
        if (body.changes?.some((c) => c.k === '@mio/keyring')) written = true
      }
      return real(url, init)
    })
    let st
    try {
      st = await on(a, () => a.signin.signIn('ana@example.com', 'first password'))
    } finally {
      vi.stubGlobal('fetch', real)
    }
    expect(failed).toBe(true)
    expect(st.kind).toBe('fail')
    expect(keyring('ana@example.com')).not.toBeNull()
    // The keyring names this budget: it is still there for the account's next device.
    const b = await device(budget('B'))
    const asked: (string | undefined)[] = []
    expect((await on(b, () => b.signin.signIn('ana@example.com', 'first password', { replace: (why) => (asked.push(why), true) }))).kind).toBe('done')
    expect(asked).toEqual([undefined])
    expect(ids(b.S.getDB())).toEqual(['tA'])
  })

  it('a keyring with no budget uploaded (from an older version) is filled only if the person agrees', async () => {
    const a = await device(budget('A'))
    expect((await on(a, () => a.signin.signIn('ana@example.com', 'first password', { create: true }))).kind).toBe('done')
    for (const k of [...objects.keys()]) if (k.startsWith('vaults/') || k.startsWith('vault-changes/')) objects.delete(k)
    const b = await device(budget('B'))
    const asked: (string | undefined)[] = []
    expect(await on(b, () => b.signin.signIn('ana@example.com', 'first password', { replace: (why) => (asked.push(why), false) }))).toEqual({ kind: 'cancelled' })
    expect(asked).toEqual(['empty'])
    expect(b.sync.syncStatus().state).toBe('off')
    expect((await on(b, () => b.signin.signIn('ana@example.com', 'first password', { replace: () => true }))).kind).toBe('done')
    expect(countUnder('vaults/')).toBe(1)
  })
})

describe('requests during sign-in', () => {
  it('each has a time limit', async () => {
    const real = globalThis.fetch
    const unlimited: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (!(init.signal instanceof AbortSignal)) unlimited.push(`${init.method ?? 'GET'} ${url}`)
      return real(url, init)
    })
    try {
      const phone = await device(budget('P'))
      await oldAccount(phone, 'old@example.com', 'old password')
      unlimited.length = 0
      expect((await on(phone, () => phone.signin.signIn('old@example.com', 'old password'))).kind).toBe('done')
      const fresh = await device(budget('F'))
      expect((await on(fresh, () => fresh.signin.signIn('new@example.com', 'first password', { create: true }))).kind).toBe('done')
      await on(fresh, () => fresh.signin.signOut())
    } finally {
      vi.stubGlobal('fetch', real)
    }
    expect(unlimited).toEqual([])
  })

  it('too many tries says so, from the account service or this app’s server', async () => {
    const real = globalThis.fetch
    const tooMany = { kind: 'fail', message: 'Too many tries. Try again in a minute' }
    const a = await device(budget('A'))
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) =>
      url.endsWith('/login') ? new Response(JSON.stringify({ error: 'Slow down.' }), { status: 429 }) : real(url, init),
    )
    try {
      expect(await on(a, () => a.signin.signIn('ana@example.com', 'first password'))).toEqual(tooMany)
    } finally {
      vi.stubGlobal('fetch', real)
    }
    makeAccount('ana@example.com', 'first password')
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) =>
      url.startsWith('/api/') ? new Response('Too many', { status: 429 }) : real(url, init),
    )
    try {
      expect(await on(a, () => a.signin.signIn('ana@example.com', 'first password'))).toEqual(tooMany)
    } finally {
      vi.stubGlobal('fetch', real)
    }
  })
})

describe('the account’s items in pages', () => {
  it('finds the keyring on a later page', async () => {
    makeAccount('ana@example.com', 'first password')
    const acct = accounts.get('ana@example.com')!
    acct.items.set('@mio/note', { v: '"first"', t: 1, seq: ++acct.seq })
    const a = await device(budget('A'))
    expect((await on(a, () => a.signin.signIn('ana@example.com', 'first password'))).kind).toBe('done')
    // One item per page, in order.
    const real = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const res = await real(url, init)
      if (!url.endsWith('/sync') || JSON.parse(String(init.body)).changes.length) return res
      const body = await res.json()
      const changes = [...body.changes].sort((x: { s: number }, y: { s: number }) => x.s - y.s)
      return new Response(JSON.stringify({ ...body, changes: changes.slice(0, 1), more: changes.length > 1 }), { status: 200 })
    })
    const b = await device(budget('B'))
    let st
    try {
      st = await on(b, () => b.signin.signIn('ana@example.com', 'first password'))
    } finally {
      vi.stubGlobal('fetch', real)
    }
    expect(st.kind).toBe('done')
    expect(await keyringCode(b)).toBe(await keyringCode(a))
    expect(ids(b.S.getDB())).toEqual(['tA'])
  })
})

describe('signing out', () => {
  it('forgets a recovery key not saved yet', async () => {
    const a = await device(budget('A'))
    const st = await on(a, () => a.signin.signIn('ana@example.com', 'first password', { create: true }))
    expect(st.kind === 'done' && st.recovery).toBeTruthy()
    expect(a.kv.get('mio-recovery-draft')).toBeTruthy()
    await on(a, () => a.signin.signOut())
    expect(a.kv.get('mio-recovery-draft')).toBeUndefined()
  })
})

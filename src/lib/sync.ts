// End-to-end encrypted sync. The server stores one opaque blob per budget and never sees the key.
//
// A budget has a data key (see keys.ts), kept on each signed-in device and, wrapped, in the keyring of the
// shared account (see signin.ts). The vault id and the encryption key are derived from it, so the server never
// sees a password, a key or the data. Two older kinds of secret still sync until their device signs in again:
// the old Money in Order accounts' secret (PBKDF2 of the password, the email as salt) and, from before accounts,
// a random 20-character code. An old account's vault, once moved, tells its devices where it went (see moveTo).
//
// The server keeps a snapshot of the budget plus a short log of changes (see worker/vault.ts).
// An edit uploads only the records written since this device's last upload; now and then a device folds
// the log into a new snapshot. Records merge commutatively and idempotently, so the log needs no locking.

import { get, set, update } from 'idb-keyval'
import { codeOf, dkOf, hex, openMoved, vaultKeys } from './keys'
import { hasNews, merge } from './merge'
import { clockMark, dbEpoch, getDB, onLocalChange, persistNow, pullNow, replaceDB, swapDB } from './store'
import { COLLECTIONS, emptyDB, type DB, type Rec } from './types'

/** PBKDF2 rounds: about half a second on a phone, once per sign-in. */
const ROUNDS = 310_000
export const MIN_PASSWORD = 8
const OFFLINE = 'Offline. Changes will sync when you’re back'
const UNREACHABLE = 'Couldn’t reach the sync server. Trying again shortly'
const REFUSED = 'The sync server refused the change'
const BUSY = 'Too many tries. Try again in a minute'
const MOVED = 'This budget has moved. Sign in again in Settings → Sync'
const LOCAL = 'Couldn’t save on this device. Trying again shortly'
/** How long saving on this device may take before a sync gives up on it (and tries again later). */
const LOCAL_TIMEOUT = 10_000
/** Unsent changes older than this make the status `stale`. */
const STALE_AFTER = 10 * 60 * 1000
/** Fold the server's change log into a new snapshot once it holds this many changes. */
const COMPACT_AT = 30
/**
 * A change also carries the records written this long before the last upload began: an edit saved by
 * another tab just then may have missed that upload's snapshot.
 */
const OVERLAP = 60 * 1000

export type SyncState = 'off' | 'idle' | 'syncing' | 'offline' | 'error'

export interface SyncConfig {
  /** the budget's data key (`dk1.` + base64), or an old account's secret, or (from before accounts) a sync code */
  code: string
  /** the account's email; missing for a sync code */
  email?: string
  /** the shared account's session (missing on a device that moved on its own, or after it was signed out) */
  token?: string
  /** the keyring's `created`: which keyring this device's data key belongs to */
  ring?: number
  /** the account's master key (base64): opens this app's keyring and wraps the account's under a new password */
  mk?: string
  /** a recovery key just made here, shown until the person says they saved it */
  pending?: string
  /** that key replaced Money in Order's own from before (say so once) */
  replaced?: boolean
  rev: string | null
  /** local edits not yet uploaded */
  dirty: boolean
  /** when the oldest edit not yet uploaded was made */
  since?: number
  last: number
  /** the budget (see dbEpoch) this code syncs; missing when saved before budgets had one */
  epoch?: string
  /** the server's changes (on top of snapshot `rev`) already merged here */
  seen?: string[]
  /** when the last upload began: records written since then aren't on the server yet. Missing: upload everything */
  mark?: number
  /** the oldest time among edits since `mark` that carry an older time than when they were made */
  from?: number
  /** the server may lack more than the records written since `mark`: upload everything next time */
  full?: boolean
  /** each tab's unsent edits (saved on this device): tab -> when the oldest was made (see takeOver) */
  unsent?: Record<string, number>
}

export interface VaultReply {
  rev: string
  /** every change in the server's log */
  changes: string[]
  /** the snapshot, when it isn't the one this device has */
  snap?: string
  /** the changes this device hasn't got */
  add: [string, string][]
  /** an old account's vault that has moved: the new data key, for the old secret (see worker/vault.ts) */
  moved?: string
}

let cfg: SyncConfig | null = null
let state: SyncState = 'off'
let errorMsg = ''
let keys: { id: string; key: CryptoKey } | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let staleTimer: ReturnType<typeof setTimeout> | null = null
let running: Promise<void> | null = null
let again = false
const listeners = new Set<() => void>()
/** Tabs share one sync state: a tab that turns sync on or off or joins a budget tells the others. */
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('money-in-order/sync') : null

class ServerError extends Error {
  constructor(readonly status: number) {
    super(String(status))
  }
}
/** The vault refuses writes (410) and no pull said where it went. */
class MovedError extends Error {}
/** Saving on this device (IndexedDB) didn't finish in time. */
class LocalError extends Error {}

/** A step on this device that may hang (IndexedDB): give up after a while, into the usual retry. */
function local<T>(p: Promise<T>): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined
  return Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new LocalError('timed out')), LOCAL_TIMEOUT)))]).finally(() =>
    clearTimeout(t),
  )
}

/** Syncs in a row that failed: each waits longer before the next try. */
let failed = 0
function backoff(): number {
  return Math.min(10 * 60_000, 15_000 * 2 ** Math.min(failed++, 6))
}

export function syncStatus() {
  return {
    state,
    error: errorMsg,
    code: cfg?.code ?? null,
    email: cfg?.email ?? null,
    /** signed in to an old Money in Order account: syncs, but should sign in to the shared account */
    legacy: !!cfg?.email && !dkOf(cfg.code),
    /** a recovery key waiting to be saved */
    pending: cfg?.pending ?? null,
    replaced: !!cfg?.replaced,
    /** signed in with the account's master key on this device (else the password is needed once to get it) */
    master: !!cfg?.mk,
    last: cfg?.last ?? 0,
    dirty: cfg?.dirty ?? false,
    /** sync is on but changes made here haven't reached the server for a while */
    stale: !!cfg?.dirty && !!cfg.since && Date.now() - cfg.since > STALE_AFTER,
  }
}

export function onSyncStatus(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function notify() {
  if (staleTimer) clearTimeout(staleTimer)
  staleTimer = null
  // Tell listeners again the moment unsent changes turn stale.
  const due = cfg?.dirty && cfg.since ? cfg.since + STALE_AFTER - Date.now() : -1
  if (due >= 0) staleTimer = setTimeout(notify, due + 50)
  for (const fn of listeners) fn()
}

function setState(s: SyncState, err = '') {
  state = s
  errorMsg = err
  notify()
}

function markDirty() {
  if (!cfg) return
  if (!cfg.dirty || !cfg.since) cfg.since = Date.now()
  cfg.dirty = true
}

function markClean() {
  if (!cfg) return
  cfg.dirty = false
  delete cfg.since
}

export function normalizeEmail(s: string): string {
  return s.trim().toLowerCase()
}

export function validEmail(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(s))
}

/** An old account's secret, from its password. Slow on purpose, so a password can't be guessed quickly. */
export async function legacySecret(email: string, password: string): Promise<string> {
  const enc = new TextEncoder()
  const pw = await crypto.subtle.importKey('raw', enc.encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveBits'])
  const salt = enc.encode('money-in-order/account/' + normalizeEmail(email))
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ROUNDS }, pw, 256))
}

/** Where the server noted that an email has an old account (a hash: the server never sees the email). */
export async function legacyEmailUrl(email: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('money-in-order/email/' + normalizeEmail(email)))
  return `/api/account/${hex(digest)}`
}

/** The vault's id and key for a sync config's code. */
export async function derive(code: string): Promise<{ id: string; key: CryptoKey }> {
  const dk = dkOf(code)
  if (dk) return vaultKeys(dk)
  const enc = new TextEncoder()
  const raw = enc.encode(code.replace(/-/g, ''))
  const idHash = await crypto.subtle.digest('SHA-256', new Uint8Array([...enc.encode('money-in-order/id/'), ...raw]))
  const keyHash = await crypto.subtle.digest('SHA-256', new Uint8Array([...enc.encode('money-in-order/key/'), ...raw]))
  const key = await crypto.subtle.importKey('raw', keyHash, 'AES-GCM', false, ['encrypt', 'decrypt'])
  return { id: hex(idHash), key }
}

function b64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

function unb64(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

async function pipe(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Blob([data as BlobPart]).stream().pipeThrough(stream))
  return new Uint8Array(await out.arrayBuffer())
}

export async function seal(db: DB, key: CryptoKey): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify({ v: 1, db }))
  const packed = await pipe(json, new CompressionStream('gzip'))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, packed as BufferSource))
  return 'v1.' + b64(iv) + '.' + b64(ct)
}

async function open(blob: string, key: CryptoKey): Promise<DB> {
  const [v, iv, ct] = blob.split('.')
  if (v !== 'v1') throw new Error('Unknown data format')
  const packed = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) as BufferSource }, key, unb64(ct) as BufferSource)
  const json = await pipe(new Uint8Array(packed), new DecompressionStream('gzip'))
  return JSON.parse(new TextDecoder().decode(json)).db as DB
}

/** The records written at or after `since`, and how many that is out of all of them. */
function changedSince(db: DB, since: number) {
  const part: Record<string, Record<string, Rec>> = {}
  let n = 0
  let total = 0
  for (const name of COLLECTIONS) {
    for (const r of Object.values(db[name]) as Rec[]) {
      total++
      if (r.u < since) continue
      ;(part[name] ??= {})[r.id] = r
      n++
    }
  }
  return { part: part as unknown as DB, n, total }
}

/** Ask for what the server has that this device lacks. */
export function pullVault(id: string, c?: SyncConfig): Promise<Response> {
  const headers: Record<string, string> = { 'X-Sync': '2' }
  if (c?.rev) {
    headers['X-Have-Rev'] = c.rev
    headers['X-Have'] = (c.seen ?? []).join(',')
  }
  return fetch(`/api/vault/${id}`, { headers, cache: 'no-store', signal: AbortSignal.timeout(30_000) })
}

/** The snapshot and changes in a reply, merged (null when it brought nothing). */
export async function openReply(r: VaultReply, key: CryptoKey): Promise<DB | null> {
  const parts = await Promise.all([...(r.snap ? [r.snap] : []), ...r.add.map((a) => a[1])].map((b) => open(b, key)))
  return parts.length ? parts.reduce(merge) : null
}

function epochOf(c: SyncConfig | null | undefined): string {
  return c?.epoch ?? ''
}

/**
 * The server's state (revision and changes) a sync state may claim this device holds when it is saved: what the
 * budget stored on this device holds, which can be behind what this tab holds in memory (its write failed, or
 * hasn't run yet). Saved as held in memory, a reopened tab missing those records would think it has them, and
 * its next snapshot would drop them from the server. Missing: the sync state's own (read as stored).
 */
const stored = new WeakMap<SyncConfig, Pick<SyncConfig, 'rev' | 'seen'>>()

/** The sync state as it may be saved (see stored). */
function durable(c: SyncConfig): SyncConfig {
  const d = stored.get(c)
  return d ? { ...c, rev: d.rev, seen: d.seen } : c
}

const TAB = Math.random().toString(36).slice(2, 10)
/** When the oldest edit made in this tab and not yet uploaded was made (null: none). */
let own: number | null = null
/** The other tabs' unsent edits this tab took over (see takeOver): tab -> when, as they saved it. */
let taken: Record<string, number> = {}

/**
 * Edits another tab saved on this device and hasn't uploaded yet. This tab takes them in as already sent (another
 * tab's), so if that tab is closed before it uploads them, nobody would: this tab sends them too.
 */
function takeOver(c: SyncConfig, saved: SyncConfig | null | undefined) {
  if (saved?.code !== c.code || epochOf(saved) !== epochOf(c)) return
  for (const [tab, t] of Object.entries(saved.unsent ?? {})) {
    if (tab === TAB) continue
    taken[tab] = t
    if (!c.dirty || !c.since) c.since = Date.now()
    c.dirty = true
    if (t - OVERLAP < (c.from ?? Infinity)) c.from = t - OVERLAP
  }
}

/** The other tabs' unsent edits as this tab saves them: its own, and the ones an upload of this tab sent are gone. */
function unsentFor(saved: SyncConfig | null | undefined, sent: number | null): Record<string, number> | undefined {
  const p = { ...(saved?.unsent ?? {}) }
  // Saved to this device well before the upload began (it pulled them in then): sent with it.
  if (sent !== null) for (const [tab, t] of Object.entries(taken)) if (p[tab] === t && t < sent - OVERLAP) delete p[tab]
  if (own === null) delete p[TAB]
  else p[TAB] = Math.min(p[TAB] ?? Infinity, own)
  return Object.keys(p).length ? p : undefined
}

/** Save this tab's sync state, unless another tab has turned sync off or joined another budget meanwhile: then follow that. */
async function saveCfg(sent: number | null = null) {
  const c = cfg
  if (!c) return
  let mine = true
  await update<SyncConfig | null>('sync', (saved) => {
    mine = saved?.code === c.code && epochOf(saved) === epochOf(c)
    if (!mine) return saved ?? null
    const unsent = unsentFor(saved, sent)
    const out = { ...durable(c) }
    if (unsent) out.unsent = unsent
    else delete out.unsent
    return out
  })
  if (!mine) await follow()
}

/** Save a sync state chosen here (turned on or off, budget joined) and tell the other tabs. */
async function storeCfg() {
  await set('sync', cfg)
  channel?.postMessage(1)
}

/** Take the sync state as another tab may have stored it: turned off, turned on, or another budget joined. */
async function follow() {
  const was = cfg
  // Couldn't read it (IndexedDB failing): this tab's own still holds. Read as "nothing stored", it would turn sync off.
  let saved: SyncConfig | null | undefined
  try {
    saved = (await get('sync')) as SyncConfig | null | undefined
  } catch {
    return
  }
  if (cfg !== was) return
  if (saved?.code === was?.code && epochOf(saved) === epochOf(was)) {
    if (was) takeOver(was, saved)
    return
  }
  if (!saved?.code) {
    cfg = null
    keys = null
    return setState('off')
  }
  // A joined budget comes with its code: take it in too (until this tab holds it, nothing syncs).
  if (epochOf(saved) !== dbEpoch()) await pullNow()
  const k = await derive(saved.code)
  if (cfg !== was) return
  cfg = saved
  keys = k
  taken = {}
  takeOver(saved, saved)
  // Edits from now on must be stamped after the last upload's mark, even if the clock stepped back since.
  clockMark(saved.mark)
  setState('idle')
}

async function syncOnce(): Promise<void> {
  // The sync state other tabs stored (if reading it fails or hangs, this tab's own still holds).
  await local(follow()).catch(() => {})
  // And what they saved: edits a tab closed before saving are left in its journal, and only this tab sends them now.
  await local(pullNow()).catch(() => {})
  const c = cfg
  const k = keys
  // Sync only the budget this code belongs to: a tab still holding a replaced one waits until it has taken the new one.
  const gone = () => cfg !== c || epochOf(c) !== dbEpoch()
  if (!c || !k || gone()) {
    // Still naming a budget this device doesn't hold (joining it failed at startup, offline say): try again.
    if (c && k && cfg === c && (await heal().catch(() => false))) again = true
    return
  }
  if (!navigator.onLine) {
    setState('offline', OFFLINE)
    return
  }
  setState('syncing')
  // Until this sync's data is saved here, the sync state is saved claiming only what it held before (see stored).
  if (!stored.has(c)) stored.set(c, { rev: c.rev, seen: c.seen })
  try {
    let done = false
    /** when the upload that went through began */
    let sent: number | null = null
    /** the vault refused a write as moved (410): the next pull must say where, or this budget can't sync here */
    let refused = false
    for (let attempt = 0; attempt < 4 && !done; attempt++) {
      const res = await pullVault(k.id, c)
      if (gone()) return // turned off or budget swapped meanwhile
      if (res.status === 200) {
        const reply = (await res.json()) as VaultReply
        const remote = await openReply(reply, k.key)
        if (gone()) return
        if (remote) {
          const here = getDB()
          if (hasNews(here, remote)) {
            replaceDB(merge(here, remote))
            // Only remember the new revision once its data is saved on this device.
            await local(persistNow())
            if (gone()) return
          }
          // Holding all the server has, with nothing waiting here: if the server still lacks something, send everything.
          const everything = !!reply.snap && reply.add.length === reply.changes.length
          if (everything && !c.dirty && hasNews(remote, getDB())) {
            markDirty()
            c.full = true
          }
        }
        c.rev = reply.rev
        c.seen = reply.changes
        // An old account's budget moved to the shared account: follow it, with everything this device has.
        if (reply.moved && c.email && !dkOf(c.code)) {
          const dk = await openMoved(reply.moved, c.code)
          if (gone()) return
          if (dk) {
            await moveTo(c, dk)
            return
          }
        }
      } else if (res.status === 404) {
        c.rev = null
        c.seen = []
        c.full = true
        markDirty()
      } else {
        throw new ServerError(res.status)
      }
      if (refused) throw new MovedError()
      if (!c.dirty) {
        done = true
        break
      }
      // Edits from now on are left for the next upload (stamped after the mark by the store's clock, even if the
      // clock steps back). Take in other tabs' edits first, so the snapshot has them.
      const mark = clockMark()
      await local(pullNow())
      if (gone()) return
      // Remember exactly what we upload: edits made while the upload is in flight must stay dirty.
      const snapshot = getDB()
      const changed = c.mark !== undefined && !c.full && c.rev ? changedSince(snapshot, Math.min(c.mark - OVERLAP, c.from ?? Infinity)) : null
      // A change that holds most of the budget (a restored backup), or a long log, is better sent as a new snapshot.
      // Dirty with nothing written since the mark: something was missed (an edit stamped before it), so send everything.
      const whole = !changed || !changed.n || (c.seen?.length ?? 0) >= COMPACT_AT || (changed.n > 50 && changed.n * 2 > changed.total)
      if (!whole && changed.n) {
        const post = await fetch(`/api/vault/${k.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: await seal(changed.part, k.key),
          signal: AbortSignal.timeout(30_000),
        })
        if (gone()) return
        if (post.status === 410) {
          refused = true // the vault moved: the next pull says where
          continue
        }
        if (post.status === 404 || post.status === 409) {
          c.full = true // the snapshot is gone, or the log is full: send everything
          continue
        }
        if (!post.ok) throw new ServerError(post.status)
        c.seen = [...(c.seen ?? []), post.headers.get('X-Change') ?? '']
      } else if (whole) {
        const put = await fetch(`/api/vault/${k.id}`, {
          method: 'PUT',
          // 'new': there is no snapshot yet; 'none': one with no revision (written before revisions were kept).
          headers: { 'Content-Type': 'text/plain', 'X-Base-Rev': c.rev === null ? 'new' : c.rev || 'none', 'X-Covers': (c.seen ?? []).join(',') },
          body: await seal(snapshot, k.key),
          signal: AbortSignal.timeout(30_000),
        })
        if (gone()) return
        if (put.status === 410) {
          refused = true // the vault moved: the next pull says where
          continue
        }
        if (put.status === 412) continue // someone else wrote first: pull, merge, try again
        if (!put.ok) throw new ServerError(put.status)
        c.rev = put.headers.get('X-Rev')
        c.seen = []
        delete c.full
      }
      c.mark = mark
      done = true
      sent = mark
      if (getDB() === snapshot) {
        markClean()
        delete c.from
        own = null
      } else {
        own = Math.min(mark, c.from ?? Infinity)
        c.since = Date.now()
        again = true
      }
    }
    if (refused && !done) throw new MovedError()
    if (done) {
      c.last = Date.now()
      failed = 0
    } else schedule(Math.min(5000 * 2 ** failed++, 10 * 60_000)) // other devices kept writing first: try again in a moment
    // What the server holds is held on this device too only once this tab's budget is saved here.
    if (await local(persistNow())) {
      if (gone()) return
      stored.set(c, { rev: c.rev, seen: c.seen })
    }
    await local(saveCfg(sent))
    if (cfg === c) setState('idle')
  } catch (e) {
    if (gone()) return
    await local(saveCfg()).catch(() => {})
    if (cfg !== c) return
    if (!navigator.onLine) return setState('offline', OFFLINE)
    const status = e instanceof ServerError ? e.status : 0
    const busy = status === 429
    const refusedNow = status >= 400 && status < 500 && status !== 408 && !busy
    const reach = e instanceof ServerError || e instanceof TypeError || (e instanceof DOMException && e.name === 'TimeoutError')
    setState(
      'error',
      e instanceof MovedError
        ? MOVED
        : e instanceof LocalError
          ? LOCAL
          : busy
            ? BUSY
            : refusedNow
              ? REFUSED
              : reach
                ? UNREACHABLE
                : 'Couldn’t sync. Trying again shortly',
    )
    // Too many tries: wait at least the minute the message promises.
    schedule(busy ? Math.max(60_000, backoff()) : backoff())
  }
}

/** Run a sync now (coalesces overlapping calls). */
export function syncNow(): Promise<void> {
  if (running) {
    again = true
    return running
  }
  running = (async () => {
    try {
      do {
        again = false
        await syncOnce()
      } while (again)
    } finally {
      running = null
    }
  })()
  return running
}

function schedule(ms: number) {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void syncNow(), ms)
}

let wired = false
function wire() {
  if (wired) return
  wired = true
  onLocalChange((since) => {
    if (!cfg) return
    const was = cfg.dirty
    markDirty()
    own = Math.min(own ?? Infinity, since, Date.now())
    // Written with an older time (a repeating payment logged for earlier today, an edit another tab left behind):
    // the next change reaches back for it.
    if (since < Date.now() - OVERLAP && since < (cfg.from ?? Infinity)) cfg.from = since
    void saveCfg().catch(() => {}) // IndexedDB failing: kept in memory, saved with the next sync
    schedule(1200)
    if (!was) notify()
  })
  // Each sync first takes the sync state other tabs stored, so these also pick up Turn on in another tab.
  if (channel) channel.onmessage = () => void syncNow()
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void syncNow()
  })
  window.addEventListener('online', () => cfg && void syncNow())
  window.addEventListener('offline', () => cfg && setState('offline', OFFLINE))
  setInterval(() => {
    if (cfg && document.visibilityState === 'visible') void syncNow()
  }, 60_000)
}

/**
 * The sync state names a budget this device doesn't hold: the app was closed after a budget was joined and before
 * it was stored (or its write failed). Unless another tab is storing it right now, join it again.
 */
async function heal(): Promise<boolean> {
  const c = cfg
  const k = keys
  if (!c || !k || c.epoch === undefined || c.epoch === dbEpoch()) return false
  await new Promise((r) => setTimeout(r, 2000))
  await local(pullNow()).catch(() => {})
  if (cfg !== c || c.epoch === dbEpoch()) return false
  const res = await pullVault(k.id).catch(() => null)
  if (cfg !== c || c.epoch === dbEpoch() || res?.status !== 200) return false
  const reply = (await res.json()) as VaultReply
  if (cfg !== c || c.epoch === dbEpoch()) return false
  await adopt(c.code, c.email, reply, { token: c.token, ring: c.ring, pending: c.pending, mk: c.mk, replaced: c.replaced })
  return true
}

/** Resume syncing at startup. Resolves after the first sync (at once when sync is off). */
export async function initSync(opts: { dirty?: boolean } = {}) {
  wire()
  await local(follow()).catch(() => {})
  if (!cfg) return
  // Changes recovered after an interrupted save may not have been uploaded yet.
  if (opts.dirty) {
    markDirty()
    cfg.full = true
  }
  await syncNow()
}

/** Resolves once the sync running now (if any) is done. */
export function syncIdle(): Promise<void> {
  return running ?? Promise.resolve()
}

/** Start syncing under a secret. Local data is merged with whatever is stored under it. */
export async function enableSync(code: string, email?: string, extra: Pick<SyncConfig, 'token' | 'ring' | 'pending' | 'mk' | 'replaced'> = {}) {
  const k = await derive(code)
  cfg = { code, email, ...extra, rev: null, dirty: true, since: Date.now(), last: 0, epoch: dbEpoch() }
  keys = k
  await storeCfg()
  wire()
  setState('idle')
  await syncNow()
}

/** An old account's devices follow its budget to the data key it moved to, uploading everything they have. */
async function moveTo(c: SyncConfig, dk: Uint8Array) {
  const code = codeOf(dk)
  const k = await derive(code)
  if (cfg !== c) return
  cfg = { code, email: c.email, rev: null, seen: [], dirty: true, full: true, since: c.since ?? Date.now(), last: c.last, epoch: c.epoch }
  keys = k
  await storeCfg()
  again = true
}

/** Take the budget stored under a secret as it is: this device's own data is replaced, so two budgets never get mixed. */
export async function adopt(code: string, email: string | undefined, reply: VaultReply, extra: Pick<SyncConfig, 'token' | 'ring' | 'pending' | 'mk' | 'replaced'> = {}) {
  const k = await derive(code)
  const remote = (await openReply(reply, k.key)) ?? emptyDB()
  // A different budget, not a merge: other tabs drop the old one instead of merging it back in.
  swapDB(remote)
  const mark = clockMark()
  // The budget is stored before the sync state that names it: a sync state naming a budget this device doesn't
  // hold never syncs (see heal).
  await local(persistNow()).catch(() => {})
  cfg = { code, email, ...extra, rev: reply.rev, seen: reply.changes, mark, dirty: false, last: Date.now(), epoch: dbEpoch() }
  keys = k
  await storeCfg()
  wire()
  setState('idle')
}

/** Sync under a secret, taking what is stored under it in place of this device's budget (as a sign-in does). */
export async function join(
  code: string,
  email: string,
  replace: () => boolean = () => true,
  extra: Pick<SyncConfig, 'token' | 'ring' | 'pending' | 'mk' | 'replaced'> = {},
): Promise<'joined' | 'cancelled' | 'empty' | 'error'> {
  const k = await derive(code)
  const res = await pullVault(k.id)
  if (res.status === 404) return 'empty'
  if (!res.ok) return 'error'
  const reply = (await res.json()) as VaultReply
  if (!replace()) return 'cancelled'
  await adopt(code, email, reply, extra)
  return 'joined'
}

/** The sync settings as they are now (a copy). */
export function syncConfig(): Readonly<SyncConfig> | null {
  return cfg ? { ...cfg } : null
}

/** Change the account details kept with the sync settings (session, keyring, pending recovery key). */
export async function updateAccount(patch: Pick<SyncConfig, 'token' | 'ring' | 'pending' | 'email' | 'mk' | 'replaced'>) {
  if (!cfg) return
  cfg = { ...cfg, ...patch }
  for (const k of Object.keys(patch) as (keyof typeof patch)[]) if (patch[k] === undefined) delete cfg[k]
  await storeCfg()
  notify()
}

/** Stop syncing on this device. Its data stays here. */
export async function disableSync() {
  cfg = null
  keys = null
  await storeCfg()
  setState('off')
}


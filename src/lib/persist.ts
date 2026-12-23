// Keeps the database in IndexedDB, safely when several tabs are open and when the page reloads mid-save.
//
// - Every write merges with what another tab stored since our own last write, so tabs never erase each other.
// - Other tabs hear about each write and take it in.
// - Records are also journaled synchronously in localStorage until their IndexedDB write completes,
//   so a reload right after logging can't lose them.
// - A different budget swapped in (joined from another device) is stored under a new epoch ('dbe'). A tab still
//   holding the old budget can't write, journal or merge it back: it drops it and takes the new one.
// - A failed write is retried (reopening the database when its connection was lost), and the journal is kept
//   until the write lands; `localSave` says when this device isn't saving.
// - A failed startup read never opens an empty budget over the real one: loadDB throws StorageError.

import { createStore, get, getMany } from 'idb-keyval'
import { hasNews, merge } from './merge'
import { clearUndo, getDB, replaceDB, setPersistence, uid } from './store'
import { COLLECTIONS, emptyDB, type CollectionName, type DB, type Rec } from './types'

/** The store idb-keyval uses by default (where the app has always kept 'db' and 'sync'); reopened when its connection is lost. */
const openStore = () => createStore('keyval-store', 'keyval')
let store = openStore()
const TAB = Math.random().toString(36).slice(2, 10)
const JOURNAL = 'money-in-order/journal/'
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('money-in-order/db') : null

/** Records written here and not yet in IndexedDB: "collection|id" -> record. */
const journal = new Map<string, Rec>()
/** Journals of earlier sessions, replayed at startup; removed once that data is written. */
const replayed = new Map<string, string>()
/** The write mark of the data this tab holds ('dbw' changes with every write), to tell whether another tab wrote since. */
const UNKNOWN = {}
let seen: unknown = UNKNOWN
let seq = 0
/** The epoch of the budget this tab holds ('' for data stored before budgets had one). */
let epoch = ''
/** A budget swapped in here isn't stored yet: it replaces whatever is, and nothing stored is taken in meanwhile. */
let fresh = false

/** What another tab stored after swapping in a different budget. */
interface Swapped {
  db: DB | undefined
  mark: unknown
  epoch: string
}

/** Whether this device is saving: 'failing' while writes to IndexedDB fail (edits live only in memory and the journal). */
export type LocalSave = 'saved' | 'failing'
let saveState: LocalSave = 'saved'
const saveListeners = new Set<() => void>()

/** Whether edits made here are being saved on this device. */
export function localSave(): LocalSave {
  return saveState
}

export function onLocalSave(fn: () => void): () => void {
  saveListeners.add(fn)
  return () => saveListeners.delete(fn)
}

function setSave(s: LocalSave) {
  if (saveState === s) return
  saveState = s
  for (const fn of saveListeners) fn()
}

/** The startup read failed: the budget stored here couldn't be opened, so nothing may be written over it. */
export class StorageError extends Error {}
let blocked = false

/** WebKit loses the connection to its IndexedDB server ("Connection to Indexed Database server lost"); only a new one works. */
function lostConnection(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name
  return name === 'InvalidStateError' || name === 'UnknownError' || /connection|closing/i.test(String((e as Error | null)?.message ?? e))
}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    p,
    new Promise<never>((_, reject) => (t = setTimeout(() => reject(new StorageError('IndexedDB timed out')), ms))),
  ]).finally(() => clearTimeout(t))
}

let askedPersist = false
/** Ask the browser not to evict this site's data (once, after something was saved). */
function askPersist() {
  if (askedPersist) return
  askedPersist = true
  try {
    void navigator.storage?.persist?.()?.catch(() => {})
  } catch {
    // not offered here
  }
}

function split(key: string): [CollectionName, string] {
  const i = key.indexOf('|')
  return [key.slice(0, i) as CollectionName, key.slice(i + 1)]
}

function recIn(db: DB, key: string): Rec | undefined {
  const [name, id] = split(key)
  return (db[name] as Record<string, Rec> | undefined)?.[id]
}

/** A journal this big isn't worth the main-thread time while IndexedDB is saving: it has the records shortly. */
const JOURNAL_MAX = 1_000_000

function saveJournal() {
  try {
    if (!journal.size) return localStorage.removeItem(JOURNAL + TAB)
    const raw = JSON.stringify({ epoch, recs: [...journal] })
    // Too big: the journal as it was stays (older edits of these records merge harmlessly). Never dropped while
    // IndexedDB is failing: then it is the only copy of these edits.
    if (raw.length > JOURNAL_MAX && saveState === 'saved') return
    localStorage.setItem(JOURNAL + TAB, raw)
  } catch {
    // storage blocked or full: the journal as it was stays
  }
}

/**
 * The saved database, plus anything a reload interrupted before it reached IndexedDB. Throws StorageError when
 * IndexedDB is there but can't be read (an empty budget shown then would be merged over the real one).
 */
export async function loadDB(): Promise<{ db: DB | null; replayed: boolean }> {
  let saved: DB | undefined
  for (let attempt = 0; ; attempt++) {
    try {
      const [db, mark, e] = await within(getMany(['db', 'dbw', 'dbe'], store), 8000)
      saved = db as DB | undefined
      seen = mark
      epoch = (e as string | undefined) ?? ''
      break
    } catch (e) {
      if (attempt === 0) {
        // Often a lost or stuck connection: a new one usually works.
        store = openStore()
        continue
      }
      // No IndexedDB at all: nothing can be stored here, so run in memory.
      if (typeof indexedDB === 'undefined') break
      blocked = true
      throw new StorageError(String((e as Error)?.message ?? e))
    }
  }
  const extra = journaled((k, raw) => replayed.set(k, raw))
  const news = !!extra && hasNews(saved ?? emptyDB(), extra)
  return { db: news ? merge(saved ?? emptyDB(), extra!) : (saved ?? null), replayed: news }
}

/** The records other tabs journaled for the budget held here (`each` hears of every journal read). */
function journaled(each?: (key: string, raw: string) => void): DB | null {
  let extra: DB | null = null
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k?.startsWith(JOURNAL) || k === JOURNAL + TAB) continue
      const raw = localStorage.getItem(k) ?? '[]'
      each?.(k, raw)
      // Older journals are plain lists (of the budget stored then); one of a budget swapped out since is dropped.
      const data = JSON.parse(raw) as [string, Rec][] | { epoch: string; recs: [string, Rec][] }
      const [from, recs] = Array.isArray(data) ? ['', data] : [data.epoch, data.recs]
      if (from !== epoch) continue
      const part = emptyDB() as unknown as Record<string, Record<string, Rec>>
      for (const [key, rec] of recs) {
        const [name, id] = split(key)
        if ((COLLECTIONS as readonly string[]).includes(name)) part[name][id] = rec
      }
      extra = merge(extra ?? emptyDB(), part as unknown as DB)
    }
  } catch {
    // unreadable journal: nothing to take in
  }
  return extra
}

/**
 * Write a snapshot of the budget of epoch `e` (`fresh`: swapped in here, written as is). Returns the merged
 * database when another tab had stored something this one lacks, or, when another tab has swapped in a
 * different budget, what it stored (and writes nothing).
 */
function write(db: DB, e: string, fresh: boolean): Promise<{ news?: DB; swapped?: Swapped }> {
  // The mark of the data this snapshot was taken from: a pull that takes in another tab's write after this moment
  // moves `seen`, but this snapshot still lacks that write.
  const from = seen
  return store('readwrite', (os) => {
    return new Promise<{ news?: DB; swapped?: Swapped }>((resolve, reject) => {
      const out: { news?: DB; swapped?: Swapped } = {}
      const put = (data: DB) => {
        seen = `${TAB}:${++seq}`
        os.put(data, 'db')
        os.put(seen, 'dbw')
        if (fresh) os.put(e, 'dbe')
      }
      if (fresh) put(db)
      else {
        const t = os.get('dbw')
        const v = os.get('dbe')
        v.onsuccess = () => {
          const era = (v.result as string | undefined) ?? ''
          if (era === e && t.result === from) return put(db)
          // Someone else wrote last (another tab, or an earlier session): keep their records too.
          const g = os.get('db')
          g.onsuccess = () => {
            const stored = g.result as DB | undefined
            if (era !== e) out.swapped = { db: stored, mark: t.result, epoch: era }
            else if (stored && hasNews(db, stored)) put((out.news = merge(db, stored)))
            else put(db)
          }
        }
      }
      os.transaction.oncomplete = () => resolve(out)
      os.transaction.onerror = os.transaction.onabort = () => reject(os.transaction.error)
    })
  })
}

/** Another tab swapped in a different budget: drop this one, with anything of it not yet stored, and take that. */
function adopt(other: Swapped) {
  epoch = other.epoch
  seen = other.mark
  journal.clear()
  saveJournal()
  clearUndo()
  replaceDB(other.db ?? emptyDB())
}

/** Take in what another tab saved. */
async function pull() {
  const e = epoch
  const was = seen
  try {
    if ((await get('dbw', store)) !== seen) {
      const [stored, mark, era] = await getMany(['db', 'dbw', 'dbe'], store)
      // A budget swapped in here (meanwhile, or not stored yet) replaces whatever is stored.
      if (fresh || epoch !== e) return
      if ((era ?? '') !== epoch) return adopt({ db: stored as DB | undefined, mark, epoch: era ?? '' })
      if (stored && hasNews(getDB(), stored)) replaceDB(merge(getDB(), stored))
      // A write of this tab began meanwhile: it set its own mark, and a snapshot it took before this merge must
      // still merge with what is stored (see write), so the mark it expects stays.
      if (seen === was) seen = mark
    }
  } catch {
    // IndexedDB unavailable
  }
  if (fresh || epoch !== e) return
  // A tab closed right after an edit, before storing it, left it in its journal: take it in now rather than
  // at the next start (a tab still saving its own is taken in early, which changes nothing). Nobody else will
  // send it to other devices, so it counts as an edit made here.
  const left = journaled()
  if (left && hasNews(getDB(), left)) replaceDB(merge(getDB(), left), { local: true })
}

export function startPersistence(opts: { replayed: boolean }) {
  let pending: DB | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  /** the last write: whether it landed */
  let last: Promise<boolean> = Promise.resolve(true)
  let failures = 0
  const flush = (): Promise<boolean> => {
    if (timer) clearTimeout(timer)
    timer = null
    // The stored budget couldn't be read: writing now would replace it.
    if (blocked) return Promise.resolve(false)
    if (!pending) return last
    const snap = pending
    const e = epoch
    const f = fresh
    pending = null
    last = write(snap, e, f).then(
      ({ news, swapped }) => {
        failures = 0
        setSave('saved')
        askPersist()
        // Swapped meanwhile: this snapshot's budget is gone.
        if (epoch !== e) return false
        if (swapped) {
          adopt(swapped)
          return false
        }
        if (f) fresh = false
        for (const [key, rec] of journal) if (recIn(snap, key)?.u === rec.u) journal.delete(key)
        saveJournal()
        try {
          for (const [k, raw] of replayed) if (localStorage.getItem(k) === raw) localStorage.removeItem(k)
        } catch {
          // storage blocked
        }
        replayed.clear()
        if (news) replaceDB(merge(getDB(), news))
        channel?.postMessage(1)
        return true
      },
      (err) => {
        // Not saved (storage full, or the connection lost): the journal keeps the records; try again, with a
        // new connection when the old one is gone. The retry writes the budget as it is now, never this older
        // snapshot: a write behind this one may have landed meanwhile, and the snapshot would go over it (its mark
        // is the newest), taking that write's edits back out.
        if (epoch !== e) return false
        // A lost connection never works again; a failed open (idb-keyval keeps its rejection) neither: start afresh.
        if (lostConnection(err) || failures >= 1) store = openStore()
        failures++
        setSave('failing')
        saveJournal()
        pending ??= getDB()
        if (timer) clearTimeout(timer)
        timer = setTimeout(flush, Math.min(30_000, 250 * 2 ** failures))
        return false
      },
    )
    return last
  }
  setPersistence({
    save(db) {
      pending = db
      if (timer) clearTimeout(timer)
      timer = setTimeout(flush, 250)
    },
    wrote(recs) {
      for (const [name, rec] of recs) journal.set(`${name}|${rec.id}`, rec)
      saveJournal()
    },
    flush,
    pull,
    replace() {
      epoch = uid()
      fresh = true
      journal.clear()
      saveJournal()
    },
    epoch: () => epoch,
  })
  if (channel) channel.onmessage = () => void pull()
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flush()
    else void pull()
  })
  window.addEventListener('pagehide', () => void flush())
  if (opts.replayed) {
    pending = getDB()
    void flush()
  }
}

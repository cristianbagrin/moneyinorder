import type { ComponentChildren } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { transactionsCSV } from '../lib/export'
import { refreshRates } from '../lib/rates'
import { accountsInOrder } from '../lib/accounts'
import { DEFAULT_SETTINGS } from '../lib/budget'
import { addSource, changeBase, deleteSource, placeAccount, placeCurrency, placeSource, renameSource, restoreBackup, setTrackAccounts, settings, sources, unarchiveCategory, undoable, updateSettings } from '../lib/store'
import { replaceRecoveryKey, signOut, switchToAccountKeys } from '../lib/signin'
import { AccountForm, NO_AUTOFILL, WhoField, fieldValue } from '../ui/account'
import type { DB, Source } from '../lib/types'
import { Segmented, Switch } from '../ui/controls'
import { CurrencyPicker } from '../ui/currency'
import { useIndex, useSync } from '../ui/hooks'
import { IconPlus, toast, useTapAway } from '../ui/kit'
import { Sheet } from '../ui/sheet'
import { play, setSoundOn, soundOn } from '../ui/sound'
import { sortKey, useSortable } from '../ui/sortable'
import '../ui/accounts.css'
import './settings.css'

/*
  Settings: one window over the app (a sheet from the bottom on a phone), modeled on Chinese Brain's.
  The sections on the left (a strip of chips on a phone) with a search over them; every section on one page that
  scrolls, the one in view lit. Each section is a rounded group of one-line rows: the label left, its control right
  (a switch, a segmented control, a button). Rows that hold more (accounts, currencies, income) are blocks.
  A section's Reset shows only while one of its choices differs from its default.
*/

type SecId = 'sync' | 'accounts' | 'currencies' | 'income' | 'savings' | 'sound' | 'archived' | 'data'
const SECS: { id: SecId; label: string; icon: string }[] = [
  { id: 'sync', label: 'Sync', icon: '<path d="M7 18.5h10.5a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.5 9.3 4.6 4.6 0 0 0 7 18.5z"/>' },
  { id: 'accounts', label: 'Accounts', icon: '<rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M3 10h18M16.5 14.5h.01"/>' },
  { id: 'currencies', label: 'Currencies', icon: '<circle cx="9" cy="9" r="5.5"/><path d="M14.2 8.7A5.5 5.5 0 1 1 8.7 14.2"/>' },
  { id: 'income', label: 'Income', icon: '<path d="M12 3.5v11M7.5 10l4.5 4.5 4.5-4.5M4 15.5v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>' },
  { id: 'savings', label: 'Savings', icon: '<path d="M5 9.5h14v8.5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z"/><path d="M8 9.5V7a4 4 0 0 1 8 0v2.5M12 13.5v2.5"/>' },
  { id: 'sound', label: 'Sound', icon: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11"/>' },
  { id: 'archived', label: 'Archived', icon: '<rect x="3" y="4.5" width="18" height="4.5" rx="1.5"/><path d="M5 9v8.5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4"/>' },
  { id: 'data', label: 'Your data', icon: '<ellipse cx="12" cy="6" rx="7.5" ry="2.8"/><path d="M4.5 6v12c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8V6M4.5 12c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8"/>' },
]
const SAVE_STEPS = [0.1, 0.15, 0.2, 0.25, 0.3, 0.4] as const

// The section shown last, so the window opens where it was left.
let lastSec: SecId = 'sync'

function Glyph(props: { d: string }) {
  return <svg class="st-gl" viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: props.d }} />
}

/** One line: the label left, its control right. */
function Row(props: { label: ComponentChildren; children?: ComponentChildren; class?: string }) {
  return (
    <div class={props.class ? `st-row ${props.class}` : 'st-row'}>
      <span class="st-l">{props.label}</span>
      {props.children}
    </div>
  )
}

/** A row that holds more than a control (pills, a form). */
function Block(props: { children: ComponentChildren }) {
  return <div class="st-blk">{props.children}</div>
}

function Sec(props: { id: SecId; label: string; reset?: () => void; children: ComponentChildren }) {
  return (
    <section class="st-sec" data-s={props.id} aria-labelledby={`st-s-${props.id}`}>
      <div class="st-sh">
        <h3 id={`st-s-${props.id}`}>{props.label}</h3>
        {props.reset && (
          <button type="button" class="st-reset" onClick={props.reset}>
            Reset
          </button>
        )}
      </div>
      <div class="st-grp">{props.children}</div>
    </section>
  )
}

const words = (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean)
/** What a row is found by: what it shows and the names of its controls. */
const rowText = (r: Element) => [r.textContent ?? '', ...[...r.querySelectorAll('[aria-label]')].map((b) => b.getAttribute('aria-label'))].join(' ').toLowerCase()

export function Settings(props: { open: boolean; onClose: () => void; onAccounts: () => void }) {
  return (
    <Sheet open={props.open} onClose={props.onClose} title="Settings" variant="settings">
      {props.open && <Window onAccounts={props.onAccounts} />}
    </Sheet>
  )
}

function Window(props: { onAccounts: () => void }) {
  const ix = useIndex()
  const s = ix.settings
  const [sound, setSound] = useState(soundOn())
  const [sec, setSec] = useState<SecId>(lastSec)
  const [q, setQ] = useState('')
  const [none, setNone] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const toc = useRef<HTMLDivElement>(null)
  const find = useRef<HTMLInputElement>(null)
  const jumping = useRef(0)
  const archived = ix.cats.filter((c) => c.archived)
  const list = SECS.filter((x) => x.id !== 'archived' || archived.length)

  const light = (id: SecId) => {
    lastSec = id
    setSec(id)
  }

  /* One page, every section on it: the list jumps to a section, and the section in view is the one lit (the line
     a quarter of the way down decides; at the very end, the last one). A jump holds the light until the scroll stops. */
  const spy = () => {
    const b = body.current
    if (!b || jumping.current) return
    const all = [...b.querySelectorAll<HTMLElement>('.st-sec:not([hidden])')]
    if (!all.length) return
    const line = b.getBoundingClientRect().top + b.clientHeight / 4
    let cur = all[0]
    for (const x of all) if (x.getBoundingClientRect().top <= line) cur = x
    if (b.scrollTop > 0 && b.scrollTop + b.clientHeight >= b.scrollHeight - 2) cur = all[all.length - 1]
    const id = cur.dataset.s as SecId
    if (id !== lastSec) light(id)
  }

  const jump = (to: SecId, smooth: boolean) => {
    const b = body.current
    const x = b?.querySelector<HTMLElement>(`.st-sec[data-s="${to}"]`)
    if (!b || !x) return
    light(to)
    clearTimeout(jumping.current)
    const first = x === b.querySelector('.st-sec:not([hidden])')
    const y = first ? 0 : Math.round(b.scrollTop + x.getBoundingClientRect().top - b.getBoundingClientRect().top - parseFloat(getComputedStyle(b).paddingTop))
    if (!smooth || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      jumping.current = 0
      b.scrollTop = y
      return
    }
    jumping.current = window.setTimeout(() => (jumping.current = 0), 700)
    b.addEventListener('scrollend', () => (clearTimeout(jumping.current), (jumping.current = 0)), { once: true })
    b.scrollTo({ top: y, behavior: 'smooth' })
  }

  // Opened: to the section shown last time.
  useLayoutEffect(() => jump(lastSec, false), [])

  // The phone's strip of chips keeps the lit one in view.
  useEffect(() => {
    const t = toc.current
    const on = t?.querySelector<HTMLElement>('[aria-current="true"]')
    if (!t || !on || t.scrollWidth <= t.clientWidth) return
    t.scrollTo({ left: on.offsetLeft - (t.clientWidth - on.offsetWidth) / 2, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }, [sec])

  /* Search: every row whose words (its section's name included) hold all the words typed; the rest hide.
     Runs after every render, so rows that change while a search is on are filtered too. */
  useLayoutEffect(() => {
    const b = body.current
    if (!b) return
    const ws = words(q)
    let shown = 0
    for (const se of b.querySelectorAll<HTMLElement>('.st-sec')) {
      const name = (se.querySelector('h3')?.textContent ?? '').toLowerCase()
      let n = 0
      for (const r of se.querySelectorAll<HTMLElement>('.st-grp > *')) {
        const text = name + ' ' + rowText(r)
        const on = ws.every((w) => text.includes(w))
        r.hidden = !on
        r.classList.toggle('f0', on && !n)
        if (on) n++
      }
      se.hidden = !n
      const ti = toc.current?.querySelector<HTMLElement>(`[data-sec="${se.dataset.s}"]`)
      if (ti) ti.hidden = !n
      if (n) shown++
    }
    if (none !== !shown) setNone(!shown)
  })

  const search = (v: string) => {
    setQ(v)
    // the first section found comes to the top
    requestAnimationFrame(() => {
      const b = body.current
      if (!b) return
      b.scrollTop = 0
      const f = b.querySelector<HTMLElement>('.st-sec:not([hidden])')
      if (f) light(f.dataset.s as SecId)
    })
  }

  // ⌘F, Ctrl+F or / (outside a field) go to the search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable]')
      if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') || (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey)) {
        e.preventDefault()
        find.current?.focus()
        find.current?.select()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const tocKey = (e: KeyboardEvent) => {
    if (!/^Arrow(Up|Down|Left|Right)$/.test(e.key)) return
    e.preventDefault()
    const all = [...(toc.current?.querySelectorAll<HTMLElement>('.st-ti:not([hidden])') ?? [])]
    const i = all.indexOf(e.currentTarget as HTMLElement) + (/Up|Left/.test(e.key) ? -1 : 1)
    const n = all[(i + all.length) % all.length]
    jump(n.dataset.sec as SecId, true)
    n.focus()
  }

  const D = DEFAULT_SETTINGS
  const savingsChanged = Math.abs(s.savingsTarget - D.savingsTarget) > 0.001

  return (
    <div class={q ? 'st st-q-on' : 'st'}>
      <nav class="st-side" aria-label="Sections">
        <h2 aria-hidden="true">Settings</h2>
        <div class={q ? 'st-find on' : 'st-find'} role="search">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" />
            <path d="m16 16 4.5 4.5" />
          </svg>
          <input
            ref={find}
            type="text"
            enterKeyHint="search"
            placeholder="Search"
            aria-label="Search settings"
            autocapitalize="off"
            {...NO_AUTOFILL}
            spellcheck={false}
            value={q}
            onInput={(e) => search(e.currentTarget.value)}
            onKeyDown={(e) => {
              // Escape empties the search before it closes the window.
              if (e.key === 'Escape' && q) {
                e.preventDefault()
                e.stopPropagation()
                search('')
              }
              // Enter: to the first row found.
              if (e.key === 'Enter') {
                e.preventDefault()
                body.current?.querySelector<HTMLElement>('.st-grp > :not([hidden]) :is(button, input, label.pill)')?.focus()
              }
            }}
          />
          <button
            type="button"
            class="st-qx"
            aria-label="Clear"
            onClick={() => {
              search('')
              find.current?.focus()
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M7 7l10 10M17 7 7 17" />
            </svg>
          </button>
        </div>
        <div class="st-toc" ref={toc}>
          {list.map((x) => (
            <button key={x.id} type="button" class="st-ti" data-sec={x.id} aria-current={x.id === sec} onClick={() => jump(x.id, true)} onKeyDown={tocKey}>
              <Glyph d={x.icon} />
              <span>{x.label}</span>
            </button>
          ))}
        </div>
      </nav>

      <div class="st-body" ref={body} onScroll={spy}>
        <SyncSec />

        <Sec id="accounts" label="Accounts" reset={ix.settings.trackAccounts ? () => resetTo('Accounts', () => setTrackAccounts(false)) : undefined}>
          <Block>
            <Accounts onAccounts={props.onAccounts} />
          </Block>
          <Row label="Track accounts">
            <Switch label="Track accounts" on={!!ix.settings.trackAccounts} onChange={(on) => setTrackAccounts(on)} />
          </Row>
        </Sec>

        <Sec id="currencies" label="Currencies">
          <Block>
            <Currencies />
          </Block>
        </Sec>

        <Sec id="income" label="Income">
          <Block>
            <Sources />
          </Block>
        </Sec>

        <Sec id="savings" label="Savings" reset={savingsChanged ? () => resetTo('Savings', () => updateSettings({ savingsTarget: D.savingsTarget })) : undefined}>
          <Row label="Of each month’s income" class="st-wrap">
            <Segmented
              label="Save of each month’s income"
              value={SAVE_STEPS.find((v) => Math.abs(v - s.savingsTarget) < 0.001) ?? s.savingsTarget}
              options={SAVE_STEPS.map((v) => [v, `${Math.round(v * 100)}%`] as const)}
              onChange={(v) => updateSettings({ savingsTarget: v })}
            />
          </Row>
        </Sec>

        <Sec
          id="sound"
          label="Sound"
          reset={
            sound
              ? undefined
              : () => {
                  setSoundOn(true)
                  setSound(true)
                  play('success')
                }
          }
        >
          <Row label="Sound">
            <Switch
              label="Sound"
              on={sound}
              onChange={(on) => {
                setSoundOn(on)
                setSound(on)
                // the switch plays what it turns on
                if (on) play('success')
              }}
            />
          </Row>
        </Sec>

        {archived.length > 0 && (
          <Sec id="archived" label="Archived">
            {archived.map((c) => (
              <Row key={c.id} label={c.name}>
                <button
                  type="button"
                  class="pill sm"
                  aria-label={`Bring back ${c.name}`}
                  onClick={() => {
                    undoable(`Brought back ${c.name}`, () => unarchiveCategory(c.id))
                    play('success')
                    toast(`${c.name} is back`, { undo: true })
                  }}
                >
                  Bring back
                </button>
              </Row>
            ))}
          </Sec>
        )}

        <Sec id="data" label="Your data">
          <Row label="Backup">
            <span class="st-btns">
              <button type="button" class="pill sm" onClick={() => share(`money-in-order-${stamp()}.json`, JSON.stringify(ix.db), 'application/json')}>
                Save
              </button>
              <label class="pill sm" tabIndex={0} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), e.currentTarget.querySelector('input')?.click())}>
                Restore
                <input type="file" accept="application/json,.json" hidden onChange={restore} />
              </label>
            </span>
          </Row>
          <Row label="Transactions">
            <button type="button" class="pill sm" onClick={() => share(`money-in-order-${stamp()}.csv`, transactionsCSV(ix), 'text/csv')}>
              CSV
            </button>
          </Row>
        </Sec>

        <div class="st-none" hidden={!none}>
          No matches
        </div>

        <p class="made-by">
          Made by{' '}
          <a href="https://cristianbagrin.com/" target="_blank" rel="noopener">
            Chris
          </a>
        </p>
      </div>
    </div>
  )
}

function resetTo(label: string, fn: () => void) {
  undoable(`Reset ${label}`, fn)
  play('undo')
  toast(`${label} reset`, { undo: true })
}

async function restore(e: Event) {
  const input = e.currentTarget as HTMLInputElement
  const f = input.files?.[0]
  input.value = ''
  if (!f) return
  try {
    const data = JSON.parse(await f.text()) as DB
    if (!data.cats || !data.txns) throw new Error('not a backup')
    if (!confirm('Replace everything here with this backup?')) return
    undoable('Restored backup', () => restoreBackup(data))
    play('success')
    toast('Backup restored', { undo: true })
  } catch {
    play('error')
    toast('That isn’t a Money in Order backup')
  }
}

function stamp() {
  return new Date().toISOString().slice(0, 10)
}

async function share(name: string, text: string, type: string) {
  const file = new File([text], name, { type })
  const nav = navigator as Navigator & { canShare?: (d: unknown) => boolean }
  if (nav.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
    try {
      await navigator.share({ files: [file] })
      return
    } catch {
      /* fall through to download */
    }
  }
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

function Currencies() {
  const ix = useIndex()
  const s = ix.settings
  return (
    <CurrencyPicker
      selected={[s.base, ...s.extraCurrencies]}
      main={s.base}
      onReorder={(code, index) => {
        undoable('Moved currency', () => placeCurrency(code, index))
        play('drop')
      }}
      onChange={async (selected, main) => {
        if (main !== s.base) {
          // The first tap of the double-tap may have removed it: keep it selected whatever happens next.
          updateSettings({ extraCurrencies: selected.filter((c) => c !== s.base) })
          if (!settings().rates[main]) await refreshRates(true)
          if (!settings().rates[main]) {
            play('error')
            return toast('Couldn’t get an exchange rate. Try again online')
          }
          if (!confirm(`Plan in ${main} from now on? Every amount is converted at today's rate`)) return
          undoable(`Plan in ${main}`, () => changeBase(main))
          play('success')
          toast(`Your plan is now in ${main}`, { undo: true })
          void refreshRates(true)
          return
        }
        updateSettings({ extraCurrencies: selected.filter((c) => c !== main) })
        void refreshRates(true)
      }}
    />
  )
}

/** The accounts; tapping one opens the same sheet the rail's Total money does, where they are edited. */
function Accounts(props: { onAccounts: () => void }) {
  const ix = useIndex()
  const accounts = accountsInOrder(ix)
  const ref = useRef<HTMLDivElement>(null)
  const move = (id: string, index: number) => {
    undoable('Moved account', () => placeAccount(id, index))
    play('drop')
  }
  useSortable(ref, { flow: true, onDrop: (info) => move(info.id, info.index) })
  return (
    <div class="pills" ref={ref}>
      {accounts.map((a, i) => (
        <button
          key={a.id}
          class="pill"
          data-sort-id={a.id}
          onClick={props.onAccounts}
          onKeyDown={(e) => sortKey(e, i, accounts.length, (to) => move(a.id, to))}
        >
          {a.name} <small>{a.invest ? 'investment' : a.cur}</small>
        </button>
      ))}
      <button class="pill ghost" aria-label="Add an account" onClick={props.onAccounts}>
        <IconPlus />
      </button>
    </div>
  )
}

/** Income sources: pills (drag to change the order Today offers them in), a + that turns into a name field, a tap to rename or remove. */
function Sources() {
  useIndex()
  const list = sources()
  const [open, setOpen] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const editing = list.find((x) => x.id === open)
  const ref = useRef<HTMLDivElement>(null)
  const move = (id: string, index: number) => {
    undoable('Moved income source', () => placeSource(id, index))
    play('drop')
  }
  useSortable(ref, { flow: true, disabled: adding, onDrop: (info) => move(info.id, info.index) })
  useTapAway(!!editing, () => setOpen(null), (el) => !!el.closest(`.acc-form, [data-sort-id="${open}"]`))

  return (
    <>
      <div class="pills" ref={ref}>
        {list.map((x, i) => (
          <button
            key={x.id}
            class="pill"
            data-sort-id={x.id}
            aria-pressed={open === x.id}
            onClick={() => {
              setAdding(false)
              setOpen(open === x.id ? null : x.id)
            }}
            onKeyDown={(e) => sortKey(e, i, list.length, (to) => move(x.id, to))}
          >
            {x.name}
          </button>
        ))}
        {adding ? (
          <NewSource onDone={() => setAdding(false)} />
        ) : (
          <button
            class="pill ghost"
            aria-label="Add an income source"
            onClick={() => {
              setOpen(null)
              setAdding(true)
            }}
          >
            <IconPlus />
          </button>
        )}
      </div>
      {editing && <SourceEditor key={editing.id} x={editing} onDone={() => setOpen(null)} />}
    </>
  )
}

function NewSource(props: { onDone: () => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  useEffect(() => ref.current?.focus(), [])
  // Enter adds, Esc cancels; leaving the field with a name typed adds it too.
  const finish = (add: boolean) => {
    if (done.current) return
    done.current = true
    const name = ref.current?.value.trim()
    if (add && name) {
      undoable(`Added ${name}`, () => addSource(name))
      play('success')
    }
    props.onDone()
  }
  return (
    <input
      {...NO_AUTOFILL}
      ref={ref}
      type="text"
      class="pill-input"
      aria-label="Name"
      placeholder="Name"
      autocapitalize="words"
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(true)
        else if (e.key === 'Escape') {
          // only the field goes, not the window
          e.preventDefault()
          e.stopPropagation()
          finish(false)
        }
      }}
      onBlur={() => finish(true)}
    />
  )
}

function SourceEditor(props: { x: Source; onDone: () => void }) {
  const { x } = props
  return (
    <div class="acc-form">
      <input
        {...NO_AUTOFILL}
        type="text"
        aria-label="Name"
        autocapitalize="words"
        defaultValue={x.name}
        onBlur={(e) => {
          const name = e.currentTarget.value.trim()
          if (!name) e.currentTarget.value = x.name
          else if (name !== x.name) undoable(`Renamed ${x.name}`, () => renameSource(x.id, name))
        }}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      />
      <div class="cs-foot">
        <button
          class="link red"
          onClick={() => {
            undoable(`Removed ${x.name}`, () => deleteSource(x.id))
            play('delete')
            props.onDone()
            toast(`${x.name} removed`, { undo: true })
          }}
        >
          Remove
        </button>
      </div>
    </div>
  )
}

function SyncSec() {
  const sync = useSync()
  // Not signed in. A device still on a sync code from before accounts keeps syncing meanwhile.
  if (!sync.email) {
    return (
      <Sec id="sync" label="Sync">
        <Block>
          <AccountForm />
          {(navigator as Navigator & { standalone?: boolean }).standalone === false && <p class="hint">Add this app to your Home Screen first, then sign in there</p>}
        </Block>
      </Sec>
    )
  }

  const status =
    sync.state === 'syncing'
      ? 'Syncing…'
      : sync.state === 'offline' || sync.state === 'error'
        ? sync.error
        : sync.last
          ? `Synced ${new Date(sync.last).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
          : 'On'
  return (
    <Sec id="sync" label="Sync">
      <Row
        class="st-two"
        label={
          <>
            <b>{sync.email}</b>
            <small class={sync.state === 'error' ? 'neg' : 'muted'}>{status}</small>
          </>
        }
      >
        <button
          type="button"
          class="pill sm"
          onClick={async () => {
            if (!confirm('Sign out on this device? Your data stays here')) return
            await signOut()
          }}
        >
          Sign out
        </button>
      </Row>
      {sync.legacy ? (
        <Block>
          <p class="sync-note">Money in Order now signs in with your cristianbagrin.com account. Enter your password once to move your budget over.</p>
          <AccountForm email={sync.email} />
        </Block>
      ) : (
        <RecoveryRow key={String(sync.master)} switching={!sync.master} email={sync.email} />
      )}
    </Sec>
  )
}

/**
 * The account's recovery key, one for every app. A device signed in before Money in Order used it switches with the
 * password once; then "Make a new one" replaces the account's key (the old one stops working everywhere). Either
 * may need the password (the session ended) or, after a reset by email, the recovery key.
 */
function RecoveryRow(props: { switching: boolean; email: string }) {
  const [asking, setAsking] = useState<'password' | 'recovery' | 'old-recovery' | null>(props.switching ? 'password' : null)
  const [password, setPassword] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)

  async function run(pw?: string, rk?: string) {
    setBusy(true)
    const r = props.switching ? await switchToAccountKeys(pw ?? '', rk) : await replaceRecoveryKey(pw, rk)
    setBusy(false)
    if (r.kind === 'password') return setAsking('password')
    if (r.kind === 'recovery') return setAsking(r.old ? 'old-recovery' : 'recovery')
    if (r.kind === 'fail') {
      play('error')
      return toast(r.message)
    }
    setAsking(props.switching ? 'password' : null)
    setPassword('')
    setKey('')
    if (r.covered) toast('Your account’s recovery key covers Money in Order now')
    else if (!r.recovery) toast('Done')
  }

  const keyAsked = asking === 'recovery' || asking === 'old-recovery'
  const go = props.switching ? 'Switch' : 'Make a new one'
  return (
    <>
      {props.switching ? (
        <Block>
          <p class="sync-note">Money in Order now uses your cristianbagrin.com account’s recovery key. Enter your password once to switch.</p>
        </Block>
      ) : (
        <Row label="Recovery key">
          <button
            type="button"
            class="pill sm"
            disabled={busy || !!asking}
            onClick={() => {
              if (confirm('Make a new recovery key for your account? The one you have now stops working, in every app')) void run()
            }}
          >
            {busy && !asking ? 'Making…' : 'Make a new one'}
          </button>
        </Row>
      )}
      {asking && (
        <Block>
          <form
            class="account"
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              const pw = fieldValue(e.currentTarget, 'password')
              const rk = fieldValue(e.currentTarget, 'recovery-key')
              setPassword(pw)
              setKey(rk)
              if (pw && (!keyAsked || rk.trim())) void run(pw, keyAsked ? rk : undefined)
            }}
          >
            <WhoField email={props.email} />
            {keyAsked && (
              <p class="account-ask">
                {asking === 'recovery' ? 'Your password changed. Enter your cristianbagrin.com recovery key too.' : 'Your budget still uses the recovery key Money in Order gave you before. Enter it once.'}
              </p>
            )}
            <input
              type="password"
              name="password"
              autocomplete="current-password"
              aria-label="Password"
              placeholder="Your password"
              value={password}
              onInput={(e) => setPassword(e.currentTarget.value)}
            />
            {keyAsked && (
              <input
                type="text"
                name="recovery-key"
                class="rk-field"
                autocapitalize="characters"
                aria-label="Recovery key"
                placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX"
                value={key}
                onInput={(e) => setKey(e.currentTarget.value)}
                {...NO_AUTOFILL}
              />
            )}
            <div class="account-go">
              <button type="submit" class="pill solid" disabled={busy}>
                {busy ? (props.switching ? 'Switching…' : 'Making…') : go}
              </button>
              {!props.switching && (
                <button type="button" class="pill sm" onClick={() => setAsking(null)}>
                  Cancel
                </button>
              )}
            </div>
          </form>
        </Block>
      )}
    </>
  )
}

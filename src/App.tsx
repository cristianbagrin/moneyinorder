import { useEffect, useMemo, useState } from 'preact/hooks'
import { totalMoney } from './lib/accounts'
import { assignedAhead, monthView } from './lib/budget'
import { monthOf } from './lib/dates'
import { fmt, SEP, shownSign } from './lib/money'
import { logRepeats, redo } from './lib/store'
import { RTA, type ID, type Txn } from './lib/types'
import { useIndex, useSync, useToday } from './ui/hooks'
import { IconGear, runUndo, toast, Toasts } from './ui/kit'
import { Moved, NotSaved } from './ui/moved'
import { AccountsSheet } from './views/AccountsSheet'
import { CategorySheet } from './views/CategorySheet'
import { History } from './views/History'
import { Onboarding } from './views/Onboarding'
import { RecoveryKeyScreen } from './ui/account'
import { Plan } from './views/Plan'
import { Review } from './views/Review'
import { Settings } from './views/Settings'
import { Today } from './views/Today'
import { TxnSheet } from './views/TxnSheet'

type Route = 'today' | 'plan' | 'history' | 'review'
const TABS: { id: Route; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: 'plan', label: 'Plan' },
  { id: 'history', label: 'History' },
  { id: 'review', label: 'Review' },
]
const ROUTES: Route[] = ['today', 'plan', 'history', 'review']

function readRoute(): Route {
  const h = location.hash.replace(/^#\/?/, '')
  if (h === 'ledger') return 'history'
  return ROUTES.includes(h as Route) ? (h as Route) : 'today'
}

/** Settings is a window, not a place: an old #/settings address opens it over Today. */
function settingsAsked(): boolean {
  if (location.hash.replace(/^#\/?/, '') !== 'settings') return false
  history.replaceState(history.state, '', '#/today')
  return true
}

/** Fields that keep their own undo once you've typed in them. */
function isTextField(el: Element): boolean {
  return el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search|email|url|tel|password|number)$/.test((el as HTMLInputElement).type))
}

export function App() {
  const ix = useIndex()
  const today = useToday()
  const [settingsOpen, setSettingsOpen] = useState(settingsAsked)
  const [route, setRoute] = useState<Route>(readRoute)
  const [planMonth, setPlanMonth] = useState(monthOf(today))
  const [reviewMonth, setReviewMonth] = useState(monthOf(today))
  const [catSheet, setCatSheet] = useState<ID | null>(null)
  const [catMonth, setCatMonth] = useState(monthOf(today))
  const [txn, setTxn] = useState<Txn | null>(null)
  const [accounts, setAccounts] = useState(false)
  // opened to count: the first balance (or the first investment's) is ready to type
  const [counting, setCounting] = useState<boolean | 'invest'>(false)
  const openAccounts = (count: boolean | 'invest' = false) => {
    setCounting(count)
    setAccounts(true)
  }
  const [historyFilter, setHistoryFilter] = useState('all')

  // Back and Forward are the browser's own: each page is an entry. Settings is no entry; Back closes it on the way.
  useEffect(() => {
    const on = () => {
      if (settingsAsked()) setSettingsOpen(true)
      else setSettingsOpen(false)
      setRoute(readRoute())
    }
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  // Leaving History, by a tap or the browser's Back button, clears its filter.
  useEffect(() => {
    if (route !== 'history') setHistoryFilter('all')
  }, [route])

  // Repeating payments log themselves on their day (and catch up on the days the app wasn't open).
  useEffect(() => {
    if (!ix.settings.ready) return
    const made = logRepeats(today)
    if (!made.length) return
    const t = made[0]
    const name = t.note || (t.cat === RTA ? 'Income' : ix.catById.get(t.cat)?.name) || ''
    toast(made.length === 1 ? `Logged ${name}${SEP}${fmt(Math.abs(t.amt), t.cur)}` : `Logged ${made.length} repeating payments`)
  }, [ix, today])

  // Keep the visible months on "now" when the month rolls over.
  useEffect(() => {
    setPlanMonth(monthOf(today))
    setReviewMonth(monthOf(today))
  }, [monthOf(today)])

  // Undo / redo from the keyboard. A text field keeps its own undo once you've typed in it; while it is
  // empty or untouched since it got focus (right after logging, or after Enter in an Assigned box) the keys are the app's.
  useEffect(() => {
    let edited: EventTarget | null = null
    const onFocus = () => {
      edited = null
    }
    const onInput = (e: Event) => {
      edited = e.target
    }
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return
      const el = document.activeElement as HTMLInputElement | null
      if (el && isTextField(el) && el.value && edited === el) return
      e.preventDefault()
      if (e.shiftKey) {
        const r = redo()
        if (r) {
          toast(`Redone: ${r.label}`)
        }
      } else runUndo()
    }
    document.addEventListener('focusin', onFocus)
    document.addEventListener('input', onInput)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('focusin', onFocus)
      document.removeEventListener('input', onInput)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  // A sheet whose record is gone (deleted on another device) closes for good, so it can't pop open again later.
  useEffect(() => {
    if (txn) {
      const r = ix.db.txns[txn.id]
      if (!r || r.d) setTxn(null)
    }
    if (catSheet) {
      const c = ix.db.cats[catSheet]
      if (!c || c.d) setCatSheet(null)
    }
  }, [ix, txn, catSheet])

  if (!ix.settings.ready) {
    return (
      <>
        <div class="statusbar" />
        <Onboarding onDone={() => setRoute(readRoute())} />
        <RecoveryKeyScreen />
        <Toasts />
      </>
    )
  }

  const go = (r: Route) => {
    setSettingsOpen(false)
    // the same place twice is no new entry
    if (r === route && readRoute() === r) return window.scrollTo({ top: 0, behavior: 'smooth' })
    location.hash = `#/${r}`
    setRoute(r)
    window.scrollTo(0, 0)
  }
  const openSettings = () => setSettingsOpen(true)

  const current = monthOf(today)

  let page
  if (route === 'plan')
    page = (
      <Plan
        today={today}
        month={planMonth}
        setMonth={setPlanMonth}
        onCategory={(id) => {
          setCatMonth(planMonth)
          setCatSheet(id)
        }}
        onCount={() => openAccounts(true)}
        onSettings={openSettings}
      />
    )
  else if (route === 'history')
    page = (
      <History
        today={today}
        filter={historyFilter}
        setFilter={setHistoryFilter}
        onEdit={(t) => {
          setTxn(t)
        }}
      />
    )
  else if (route === 'review') page = <Review today={today} month={reviewMonth} setMonth={setReviewMonth} onCount={() => openAccounts('invest')} />
  else page = <Today today={today} onPlan={() => go('plan')} />

  return (
    <div class="app">
      <div class="statusbar" />
      <Rail route={route} go={go} today={today} onAccounts={() => openAccounts()} onSettings={openSettings} settingsOpen={settingsOpen} />
      <main class={`main${route === 'today' ? ' main-today' : ''}`} key={route}>
        <Moved />
        <NotSaved />
        {page}
      </main>
      <TabBar route={route} go={go} today={today} />
      <CategorySheet
        catId={catSheet}
        month={catMonth}
        current={current}
        onClose={() => setCatSheet(null)}
        onHistory={(id) => {
          setCatSheet(null)
          setHistoryFilter(id)
          go('history')
        }}
      />
      <TxnSheet txn={txn} today={today} onClose={() => setTxn(null)} />
      <Settings open={settingsOpen} onClose={() => setSettingsOpen(false)} onAccounts={() => openAccounts()} />
      <AccountsSheet open={accounts} count={counting} today={today} onClose={() => setAccounts(false)} />
      <RecoveryKeyScreen />
      <Toasts />
    </div>
  )
}

function useBadges(today: string) {
  const ix = useIndex()
  const m = monthOf(today)
  const v = useMemo(() => monthView(ix, m, m), [ix, m])
  const rta = shownSign(v.readyToAssign, ix.settings.base)
  // Below zero only because coming months are planned ahead of their income: nothing needs fixing.
  const ahead = rta < 0 && shownSign(v.readyToAssign + assignedAhead(ix, m), ix.settings.base) >= 0
  return { rta: ahead ? 0 : rta, overspent: v.overspent.length }
}

function Dot(props: { rta: number; overspent: number }) {
  if (props.rta < 0 || props.overspent > 0) return <span class="dot" aria-label="needs attention" />
  if (props.rta > 0) return <span class="dot go" aria-label="money to assign" />
  return null
}

function TabBar(props: { route: Route; go: (r: Route) => void; today: string }) {
  const b = useBadges(props.today)
  return (
    <nav class="tabbar" aria-label="Sections">
      {TABS.map((t) => (
        <button key={t.id} class="tab" aria-current={props.route === t.id ? 'page' : undefined} onClick={() => props.go(t.id)}>
          {t.label}
          {t.id === 'plan' && <Dot rta={b.rta} overspent={b.overspent} />}
        </button>
      ))}
    </nav>
  )
}

function Rail(props: { route: Route; go: (r: Route) => void; today: string; onAccounts: () => void; onSettings: () => void; settingsOpen: boolean }) {
  const ix = useIndex()
  const b = useBadges(props.today)
  const total = useMemo(() => totalMoney(ix), [ix])
  const base = ix.settings.base
  const sync = useSync()
  const stale = sync.stale || sync.legacy
  return (
    <aside class="rail">
      <button type="button" class="brand" aria-label="Money in Order, Today" onClick={() => props.go('today')}>
        <span aria-hidden="true">
          Money
          <br />
          in Order
        </span>
      </button>
      <nav>
        {TABS.map((t) => (
          <button key={t.id} class="tab" aria-current={props.route === t.id ? 'page' : undefined} onClick={() => props.go(t.id)}>
            {t.label}
            {t.id === 'plan' && <Dot rta={b.rta} overspent={b.overspent} />}
          </button>
        ))}
        <button class="tab tab-settings" aria-haspopup="dialog" aria-expanded={props.settingsOpen} onClick={props.onSettings}>
          <IconGear />
          Settings
          {stale && <span class="dot" aria-label="changes not synced" />}
        </button>
      </nav>
      <button class="rail-foot" onClick={props.onAccounts}>
        <small>Total money</small>
        <span class={`num ${shownSign(total, base) < 0 ? 'neg' : ''}`} style={{ fontSize: '17px', fontWeight: 650 }}>
          {fmt(total, base)}
        </span>
      </button>
    </aside>
  )
}

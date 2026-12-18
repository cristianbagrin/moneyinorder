import { useState } from 'preact/hooks'
import { CURRENCIES, evalAmount } from '../lib/money'
import { hasRate, refreshRates } from '../lib/rates'
import { addAccount, getDB, recordCount, seedCategories, settings, today, updateSettings } from '../lib/store'
import { RTA } from '../lib/types'
import { AccountForm, NO_AUTOFILL } from '../ui/account'
import { CurrencyPicker } from '../ui/currency'
import { IconPlus, regroup, toast } from '../ui/kit'
import { play } from '../ui/sound'

// Where the device is set to live (its time zone, then its language's region) -> the money it most likely uses.
const BY_REGION: Record<string, string> = {
  TW: 'TWD', US: 'USD', GB: 'GBP', CH: 'CHF', PL: 'PLN', MD: 'MDL', RO: 'RON', UA: 'UAH', JP: 'JPY', CN: 'CNY',
  HK: 'HKD', MO: 'MOP', SG: 'SGD', KR: 'KRW', AU: 'AUD', NZ: 'NZD', CA: 'CAD', IN: 'INR', TH: 'THB', VN: 'VND',
  MY: 'MYR', PH: 'PHP', ID: 'IDR', MX: 'MXN', BR: 'BRL', SE: 'SEK', NO: 'NOK', DK: 'DKK', CZ: 'CZK', HU: 'HUF',
  TR: 'TRY', IL: 'ILS', AE: 'AED', ZA: 'ZAR',
  AT: 'EUR', BE: 'EUR', HR: 'EUR', CY: 'EUR', EE: 'EUR', FI: 'EUR', FR: 'EUR', DE: 'EUR', GR: 'EUR', IE: 'EUR',
  IT: 'EUR', LV: 'EUR', LT: 'EUR', LU: 'EUR', MT: 'EUR', NL: 'EUR', PT: 'EUR', SK: 'EUR', SI: 'EUR', ES: 'EUR',
}
const BY_ZONE: Record<string, string> = {
  'Asia/Taipei': 'TW', 'Asia/Tokyo': 'JP', 'Asia/Shanghai': 'CN', 'Asia/Hong_Kong': 'HK', 'Asia/Macau': 'MO',
  'Asia/Singapore': 'SG', 'Asia/Seoul': 'KR', 'Europe/London': 'GB', 'Europe/Warsaw': 'PL', 'Europe/Chisinau': 'MD',
  'Europe/Bucharest': 'RO', 'Europe/Kyiv': 'UA', 'Europe/Kiev': 'UA', 'Europe/Zurich': 'CH', 'Europe/Berlin': 'DE',
  'Europe/Paris': 'FR', 'Europe/Madrid': 'ES', 'Europe/Rome': 'IT', 'Europe/Amsterdam': 'NL', 'Europe/Lisbon': 'PT',
}
function localCurrency(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const region = BY_ZONE[zone] ?? (zone.startsWith('America/') && /^en-US/i.test(navigator.language) ? 'US' : new Intl.Locale(navigator.language).maximize().region)
    const cur = region && BY_REGION[region]
    if (cur && CURRENCIES[cur]) return cur
  } catch {
    /* an old browser: the default below */
  }
  return 'USD'
}

interface DraftAccount {
  name: string
  cur: string
  bal: string
}

export function Onboarding(props: { onDone: () => void }) {
  const [step, setStep] = useState<'welcome' | 'setup' | 'join'>('welcome')
  const [main, setMain] = useState(localCurrency)
  const [selected, setSelected] = useState<string[]>(() => [localCurrency()])
  const [accounts, setAccounts] = useState<DraftAccount[]>(() => [
    { name: 'Bank', cur: localCurrency(), bal: '' },
    { name: 'Cash', cur: localCurrency(), bal: '' },
  ])
  const [busy, setBusy] = useState(false)

  if (step === 'welcome') {
    return (
      <main class="welcome">
        <h1>
          Money
          <br />
          in Order
        </h1>
        <ol class="rules">
          <li>
            <span>
              <b>Give every bit of money a job</b>
              <span>Count what you have, then plan it down to zero</span>
            </span>
          </li>
          <li>
            <span>
              <b>Log it the moment you spend</b>
              <span>Type the amount, tap the category</span>
            </span>
          </li>
          <li>
            <span>
              <b>Roll with it</b>
              <span>Overspent? Move money from somewhere else</span>
            </span>
          </li>
          <li>
            <span>
              <b>Fund the big things monthly</b>
              <span>Trips, a new phone, yearly bills: a little every month</span>
            </span>
          </li>
        </ol>
        <div class="foot">
          <button class="btn block" onClick={() => setStep('setup')}>
            Set up my budget
          </button>
          <button class="btn soft block" onClick={() => setStep('join')}>
            I already have an account
          </button>
          <p class="made-by">
            Made by{' '}
            <a href="https://cristianbagrin.com/" target="_blank" rel="noopener">
              Chris
            </a>
          </p>
        </div>
      </main>
    )
  }

  if (step === 'join') {
    return (
      <main class="welcome">
        <h1 style={{ fontSize: '34px' }}>Sign in</h1>
        <div style={{ marginTop: '24px' }}>
          <AccountForm
            signInOnly
            onDone={() => {
              // Signed in to an account with no budget here yet: set one up (it syncs from the start).
              if (!getDB().meta.settings?.ready) return setStep('setup')
              history.replaceState(null, '', '#/today')
              props.onDone()
            }}
          />
        </div>
        <div class="foot">
          <button class="btn soft block" onClick={() => setStep('welcome')}>
            Back
          </button>
        </div>
      </main>
    )
  }

  const ready = accounts.some((a) => a.name.trim())
  const curs = [main, ...selected.filter((c) => c !== main)]

  async function finish() {
    setBusy(true)
    updateSettings({ base: main, extraCurrencies: selected.filter((c) => c !== main) })
    await refreshRates(true)
    // Never count foreign money 1:1: without a rate, stop and say so.
    const used = accounts.filter((a) => a.name.trim()).map((a) => (curs.includes(a.cur) ? a.cur : main))
    const missing = [...new Set(used)].filter((c) => !hasRate(c))
    if (missing.length) {
      setBusy(false)
      play('error')
      toast(`Couldn’t get exchange rates for ${missing.join(', ')}. Check your connection`)
      return
    }
    seedCategories()
    const bal: Record<string, number> = {}
    for (const a of accounts) {
      if (!a.name.trim()) continue
      const acct = addAccount(a.name.trim(), curs.includes(a.cur) ? a.cur : main)
      bal[acct.id] = evalAmount(a.bal, acct.cur) ?? 0
    }
    // With no balances typed yet, the first real count becomes the starting balance.
    if (Object.values(bal).some((v) => v !== 0)) recordCount({ date: today(), bal, rates: settings().rates, diffTo: RTA })
    updateSettings({ ready: 1 })
    setBusy(false)
    play('success')
    history.replaceState(null, '', '#/plan')
    props.onDone()
  }

  return (
    <main class="welcome" style={{ paddingTop: 'calc(env(safe-area-inset-top) + 28px)' }}>
      <h1 style={{ fontSize: '34px' }}>Your money</h1>

      <div style={{ marginTop: '22px' }}>
        <CurrencyPicker
          selected={selected}
          main={main}
          onChange={(sel, m) => {
            setSelected(sel)
            setMain(m)
          }}
        />
        <p class="hint">Tap the currencies you use. Double-tap the one you plan in</p>
      </div>

      <div style={{ marginTop: '18px' }}>
        {accounts.map((a, i) => (
          <div class="acct-row" key={i}>
            <input
              {...NO_AUTOFILL}
              type="text"
              aria-label="Bank or wallet"
              autocapitalize="words"
              value={a.name}
              onInput={(e) => setAccounts(accounts.map((x, k) => (k === i ? { ...x, name: e.currentTarget.value } : x)))}
            />
            <button
              class="pill sm"
              aria-label={`Currency ${a.cur}. Tap to change`}
              onClick={() => {
                const next = curs[(curs.indexOf(a.cur) + 1) % curs.length] ?? main
                setAccounts(accounts.map((x, k) => (k === i ? { ...x, cur: next } : x)))
              }}
            >
              {curs.includes(a.cur) ? a.cur : main}
            </button>
            <input
              {...NO_AUTOFILL}
              type="text"
              inputMode="decimal"
              class="num"
              aria-label={`${a.name || 'Wallet'} balance`}
              placeholder="0"
              style={{ textAlign: 'right' }}
              value={a.bal}
              onInput={(e) => {
                const bal = regroup(e)
                setAccounts(accounts.map((x, k) => (k === i ? { ...x, bal } : x)))
              }}
            />
          </div>
        ))}
        <button class="pill ghost" style={{ marginTop: '12px' }} onClick={() => setAccounts([...accounts, { name: '', cur: main, bal: '' }])}>
          <IconPlus /> Account
        </button>
      </div>

      <div class="foot">
        <button class="btn block" disabled={!ready || busy} onClick={finish}>
          {busy ? 'Setting up…' : 'Start planning'}
        </button>
      </div>
    </main>
  )
}

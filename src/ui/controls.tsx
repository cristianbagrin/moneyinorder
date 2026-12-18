import './controls.css'

/*
  The one switch and the one segmented control (Chinese Brain's: Settings' .st-tg and .st-o).
  A switch is for on/off; two to a handful of short options are a segmented control.
*/

export function Switch(props: { on: boolean; label: string; onChange: (on: boolean) => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      class="switch"
      aria-checked={props.on}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.on)}
    >
      <i />
    </button>
  )
}

export function Segmented<T extends string | number>(props: {
  label: string
  value: T
  options: readonly (readonly [T, string])[]
  onChange: (v: T) => void
}) {
  const { options } = props
  const at = Math.max(
    0,
    options.findIndex(([v]) => v === props.value),
  )
  // Arrow keys move the choice, as in any radio group.
  const onKey = (e: KeyboardEvent) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
    if (!step) return
    e.preventDefault()
    const n = (at + step + options.length) % options.length
    props.onChange(options[n][0])
    const group = (e.currentTarget as HTMLElement).parentElement
    requestAnimationFrame(() => group?.querySelectorAll<HTMLElement>('button')[n]?.focus())
  }
  return (
    <span class="seg" role="radiogroup" aria-label={props.label}>
      {options.map(([v, l], i) => (
        <button
          key={String(v)}
          type="button"
          role="radio"
          aria-checked={i === at}
          tabIndex={i === at ? 0 : -1}
          onClick={() => v !== props.value && props.onChange(v)}
          onKeyDown={onKey}
        >
          {l}
        </button>
      ))}
    </span>
  )
}

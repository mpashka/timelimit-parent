import type { ComponentChildren } from 'preact'
import { useState } from 'preact/hooks'
import type { NowView, StatsView } from './api.ts'
import { AppIcon } from './apps.tsx'
import { DAY_NAMES, formatDuration } from './format.ts'
import { useScreen } from './ui.tsx'
import { type DayKind, sumBy, sumByDay, weekdayOf } from '../shared/usage.ts'

// @tag:day-stats

/** What the statistics are of: the whole child, one device, a category with its subcategories, or one app. */
export type StatsScope = 'all' | 'device' | 'category' | 'app'

const SCOPES: Array<{ scope: StatsScope, title: string }> = [
  { scope: 'all', title: 'Всё' },
  { scope: 'device', title: 'Устройство' },
  { scope: 'category', title: 'Категория' },
  { scope: 'app', title: 'Приложение' }
]

const PERIODS = [
  { days: 1, title: '1 день' },
  { days: 3, title: '3 дня' },
  { days: 7, title: 'Неделя' },
  { days: 14, title: '2 недели' },
  { days: 30, title: '30 дней' }
]
const WEEK = 2

const KINDS: Array<{ kind: DayKind, title: string, per: string }> = [
  { kind: 'all', title: 'все', per: 'в день' },
  { kind: 'weekdays', title: 'будни', per: 'в будний день' },
  { kind: 'weekend', title: 'выходные', per: 'в выходной' }
]

/** Days with a value over their bar; a month of bars has no room for one. */
const LABELLED_DAYS = 14

export const statsHref = (scope: StatsScope, id?: string): string =>
  `#/view/stats/${scope}${id === undefined ? '' : `/${encodeURIComponent(id)}`}`

type Item = StatsView['usage'][number]

/** Which items a scope takes: a device's, an app's, or a category's with its subcategories. */
export function scopeFilter (categories: Array<{ id: string, parentId: string | null }>, scope: StatsScope, id: string | null): (item: Item) => boolean {
  const subtree = new Set<string | null>([id])
  for (const category of categories) if (category.parentId !== null && subtree.has(category.parentId)) subtree.add(category.id)
  switch (scope) {
    case 'all': return () => true
    case 'device': return (item) => item.deviceId === id
    case 'app': return (item) => item.packageName === id
    case 'category': return (item) => subtree.has(item.categoryId)
  }
}

const dateOf = (day: number): string =>
  new Date(day * 86400000).toLocaleDateString('ru', { day: 'numeric', month: 'long', timeZone: 'UTC' })

/** «2:05» over a bar. */
const shortDuration = (ms: number): string => {
  const minutes = Math.floor(ms / 60000)
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`
}

/** Under a bar: the weekday for a week, the date for two, the first day of each week for a month. */
function barLabel (day: number, days: number, first: boolean): string {
  if (days <= 7) return DAY_NAMES[weekdayOf(day)]
  const date = new Date(day * 86400000).getUTCDate()
  if (days <= LABELLED_DAYS) return String(date)
  return first || weekdayOf(day) === 0 ? String(date) : ''
}

/**
 * Bars by day with the time over each one while they fit (two weeks), the weekday or date under it;
 * a press on a bar names its day and time — a month of bars has no room for values otherwise.
 */
function DayBars ({ days, toDay, compact = false }: { days: Array<{ day: number, ms: number }>, toDay: number, compact?: boolean }) {
  const [chosen, setChosen] = useState<number | null>(null)
  const longest = Math.max(1, ...days.map((item) => item.ms))
  const picked = days.find((item) => item.day === chosen)
  return (
    <>
      <p class='muted small day-picked' aria-live='polite'>
        {picked === undefined ? 'Нажмите на столбик — покажу день' : <><b>{DAY_NAMES[weekdayOf(picked.day)]}, {dateOf(picked.day)}</b>: {formatDuration(picked.ms)}</>}
      </p>
      <div class={`day-bars ${days.length > LABELLED_DAYS ? 'dense' : ''} ${compact ? 'compact' : ''}`}>
        {days.map((item, index) => (
          <button
            type='button'
            key={item.day}
            class={`day-bar ${item.day === toDay ? 'today' : ''} ${weekdayOf(item.day) >= 5 ? 'weekend' : ''} ${item.day === chosen ? 'chosen' : ''}`}
            aria-pressed={item.day === chosen}
            aria-label={`${dateOf(item.day)}: ${formatDuration(item.ms)}`}
            onClick={() => setChosen(item.day === chosen ? null : item.day)}
          >
            <span class='small'>{days.length <= LABELLED_DAYS && item.ms > 0 ? shortDuration(item.ms) : ''}</span>
            <i style={{ height: `${Math.round(item.ms / longest * 100)}%` }} />
            <span class='muted small'>{barLabel(item.day, days.length, index === 0)}</span>
          </button>
        ))}
      </div>
    </>
  )
}

/**
 * Statistics by day: one screen for everything, a device, a category or an app — the scope is in the
 * address, the period and the days are chosen here. Totals, bars and the breakdown below come from
 * one sum, so they always agree.
 */
export function DayStats ({ scope, id }: { scope: StatsScope, id: string | null }) {
  const view = useScreen<StatsView>()
  const [period, setPeriod] = useState(WEEK)
  const [kind, setKind] = useState<DayKind>('all')
  const days = PERIODS[period].days
  const fromDay = Math.max(view.toDay - days + 1, view.fromDay)
  const sums = sumByDay(view.usage.filter(scopeFilter(view.categories, scope, id)), { fromDay, toDay: view.toDay, kind })
  const per = KINDS.find((item) => item.kind === kind)!
  const range = fromDay === view.toDay ? dateOf(fromDay) : `${dateOf(fromDay)} – ${dateOf(view.toDay)}`
  return (
    <>
      <p class='muted small'><button type='button' class='link' onClick={() => history.back()}>← Назад</button></p>
      <div class='segmented scope-switch' role='tablist' aria-label='По чему'>
        {SCOPES.map((item) => (
          <button type='button' role='tab' key={item.scope} aria-selected={item.scope === scope} onClick={() => location.replace(defaultHref(view, item.scope))}>{item.title}</button>
        ))}
      </div>
      {scope !== 'all' ? <ScopeChoice scope={scope} id={id} /> : null}
      <section class='list-head stats-head'>
        <div>
          <div class='muted small'>{scopeName(view, scope, id)} · {range}{kind === 'weekdays' ? ' · пн–пт' : kind === 'weekend' ? ' · сб–вс' : ''}</div>
          <div class='big'>{formatDuration(sums.totalMs)} <small class='muted'>{formatDuration(sums.days.length === 0 ? 0 : sums.totalMs / sums.days.length)} {per.per}</small></div>
        </div>
      </section>
      <div class='stats-controls'>
        <span class='stepper'>
          <button type='button' aria-label='Короче' disabled={period === 0} onClick={() => setPeriod(period - 1)}>−</button>
          <output>{PERIODS[period].title}</output>
          <button type='button' aria-label='Длиннее' disabled={period === PERIODS.length - 1} onClick={() => setPeriod(period + 1)}>+</button>
        </span>
        <div class='segmented day-kind' role='tablist' aria-label='Какие дни'>
          {KINDS.map((item) => <button type='button' role='tab' key={item.kind} aria-selected={item.kind === kind} onClick={() => setKind(item.kind)}>{item.title}</button>)}
        </div>
      </div>
      {kind === 'weekdays' ? <p class='muted small'>Будни — пн–пт; праздников TimeLimit не знает.</p> : null}
      {view.appUsageProblem ? <p class='muted small'>Время по приложениям недоступно: {view.appUsageProblem}</p> : null}
      <DayBars days={sums.days} toDay={view.toDay} />
      <Breakdown scope={scope} items={sums.items} />
    </>
  )
}

function scopeName (view: StatsView, scope: StatsScope, id: string | null): string {
  switch (scope) {
    case 'all': return view.child.name
    case 'device': return view.devices.find((device) => device.deviceId === id)?.name ?? 'устройство'
    case 'category': return view.categories.find((category) => category.id === id)?.title ?? 'категория'
    case 'app': return view.apps.find((app) => app.packageName === id)?.title ?? id ?? 'приложение'
  }
}

/** Switching what the statistics are of starts at the one with the most time in the stored days. */
function defaultHref (view: StatsView, scope: StatsScope): string {
  const top = (key: (item: Item) => string | null) => sumBy(view.usage, key).find((item) => item.key !== null)?.key ?? undefined
  switch (scope) {
    case 'all': return statsHref('all')
    case 'device': return statsHref('device', top((item) => item.deviceId) ?? view.devices[0]?.deviceId)
    case 'category': return statsHref('category', top((item) => view.categories.find((category) => category.id === item.categoryId && category.depth === 0)?.id ?? null) ?? view.categories[0]?.id)
    case 'app': return statsHref('app', top((item) => item.packageName))
  }
}

/** Which device, category or app: the devices, the category tree, the apps that have time in the stored days. */
function ScopeChoice ({ scope, id }: { scope: StatsScope, id: string | null }) {
  const view = useScreen<StatsView>()
  const options = scope === 'device'
    ? view.devices.map((device) => ({ value: device.deviceId, title: device.name }))
    : scope === 'category'
      ? view.categories.map((category) => ({ value: category.id, title: `${' '.repeat(category.depth * 3)}${category.title}` }))
      : [...view.apps].sort((a, b) => a.title.localeCompare(b.title)).map((app) => ({ value: app.packageName, title: app.title }))
  return (
    <select class='scope-choice' aria-label='Что именно' value={id ?? ''} onChange={(event) => location.replace(statsHref(scope, event.currentTarget.value))}>
      {id === null || !options.some((option) => option.value === id) ? <option value={id ?? ''} disabled>— выберите —</option> : null}
      {options.map((option) => <option key={option.value} value={option.value}>{option.title}</option>)}
    </select>
  )
}

/**
 * What the time is made of: for everything and a device — the category tree, each with its
 * subcategories; for a category — its apps; for an app — the devices. A row leads to its own statistics.
 */
function Breakdown ({ scope, items }: { scope: StatsScope, items: Item[] }) {
  const view = useScreen<StatsView>()
  if (items.length === 0) return <p class='muted small'>За эти дни времени нет.</p>
  if (scope === 'app') {
    return (
      <section class='list rows'>
        {sumBy(items, (item) => item.deviceId).map(({ key, ms }) => (
          <BreakdownRow key={key} href={statsHref('device', key)} title={view.devices.find((device) => device.deviceId === key)?.name ?? 'удалённое устройство'} ms={ms} />
        ))}
      </section>
    )
  }
  if (scope === 'category') {
    return (
      <section class='list rows'>
        {sumBy(items, (item) => item.packageName).map(({ key, ms }) => {
          const app = view.apps.find((item) => item.packageName === key) ?? { packageName: key, title: key, icon: null }
          return <BreakdownRow key={key} href={statsHref('app', key)} title={app.title} ms={ms} icon={<AppIcon app={app} />} />
        })}
      </section>
    )
  }
  const own = new Map(sumBy(items, (item) => item.categoryId).map(({ key, ms }) => [key, ms]))
  const below = (id: string): number =>
    (own.get(id) ?? 0) + view.categories.filter((category) => category.parentId === id).reduce((sum, category) => sum + below(category.id), 0)
  const withTime = view.categories.map((category) => ({ category, ms: below(category.id) })).filter(({ ms }) => ms > 0)
  return (
    <section class='list rows'>
      {withTime.map(({ category, ms }) => (
        <BreakdownRow key={category.id} href={statsHref('category', category.id)} depth={category.depth}
          title={category.depth > 0 ? `в том числе ${category.title}` : category.title} ms={ms} />
      ))}
      {own.has(null) ? <BreakdownRow href={null} title='Без категории' ms={own.get(null)!} /> : null}
    </section>
  )
}

function BreakdownRow ({ href, title, ms, depth = 0, icon }: { href: string | null, title: string, ms: number, depth?: number, icon?: ComponentChildren }) {
  const body = (
    <>
      {icon}
      <span class='grow'><span class={depth === 0 ? 'name category' : 'name'}>{title}</span></span>
      <span class='value'>{formatDuration(ms)}</span>
    </>
  )
  return (
    <div class='list-row' style={{ '--depth': depth }}>
      {href === null ? <div class='line-main'>{body}</div> : <a class='line-main' href={href} onClick={(event) => { event.preventDefault(); location.replace(href) }}>{body}</a>}
    </div>
  )
}

/**
 * Inside an open row of View: the last seven days as small bars and their total; a press opens the
 * full statistics of the same scope. A device, a category or an app, as the row is.
 */
export function WeekStrip ({ scope, id, depth }: { scope: StatsScope, id: string, depth: number }) {
  const view = useScreen<NowView>()
  const { fromDay, toDay, usage } = view.week
  const sums = sumByDay(usage.filter(scopeFilter(view.categories, scope, id)), { fromDay, toDay })
  return (
    <div class='list-row week-strip' style={{ '--depth': depth }}>
      <div class='week-bars'>
        <DayBars days={sums.days} toDay={toDay} compact />
      </div>
      <div class='line-main week-foot'>
        <span class='grow muted small'>7 дней · {formatDuration(sums.totalMs)}</span>
        <a class='go small' href={statsHref(scope, id)}>Статистика ›</a>
      </div>
    </div>
  )
}

import { useState } from 'preact/hooks'
import type { AppTime, CategoryNow, CategoryRow, NowView } from './api.ts'
import { AppIcon, appHref, NewAppRow } from './apps.tsx'
import { formatDuration, formatUntil, shortUntil } from './format.ts'
import { manageCategoryHref } from './category.tsx'
import { ChildDevices } from './home.tsx'
import { Icon } from './icons.tsx'
import { ActionButton, ListRow, RowMenu, useApp, useScreen } from './ui.tsx'
import { WINDOW_NAMES } from '../shared/schedules.ts'

// @tag:category-tree

const MINUTE = 60000
const BONUS_PRESETS = [5, 30, 60]
const BONUS_STEP = 5
const BONUS_DEFAULT = 15

/** View.Categories: what is on now, then the category tree with today's time; everything to do is in the ⋮ of a row. */
export function ViewCategories () {
  const view = useScreen<NowView>()
  const [opened, setOpened] = useState<string[]>([])
  const toggle = (key: string) => () => setOpened(opened.includes(key) ? opened.filter((item) => item !== key) : [...opened, key])
  const roots = view.categories.filter((category) => category.depth === 0)
  const total = view.apps === null
    ? roots.reduce((sum, category) => sum + category.usedTodayMs, 0)
    : view.apps.reduce((sum, app) => sum + app.ms, 0)
  const lastOfSiblings = (category: CategoryNow) => view.categories.filter((item) => item.parentId === category.parentId).at(-1)?.id === category.id
  return (
    <>
      <section class='hero row'>
        <div>
          <div class='muted small'>Всего сегодня</div>
          <div class='big'>{formatDuration(total)}</div>
        </div>
        <a class='icon-link' href='#/manage/categories' aria-label='Управлять' title='Управлять'><Icon name='sliders' /></a>
      </section>
      <ScheduleBarCard />
      {view.devices.length === 0 ? <ChildDevices /> : null}
      {view.newApps.map((app) => <NewAppRow key={app.packageName} app={app} categories={roots.map(({ id, title }) => ({ id, title }))} />)}
      <section class='list rows'>
        {view.categories.map((category) => (
          <ListRow key={category.id} depth={category.depth} last={lastOfSiblings(category)} open={opened.includes(category.id)} toggle={toggle(category.id)}
            menu={<CategoryMenu category={category} />}
            expanded={<CategoryApps category={category} opened={opened} toggle={toggle} />}>
            <CategoryLine category={category} />
          </ListRow>
        ))}
      </section>
      {view.appUsageProblem ? <p class='muted small'>Время по приложениям недоступно: {view.appUsageProblem}</p> : null}
    </>
  )
}

/** The Schedule Bar: the window on now, or 🕒 till the next one and which it is. */
// @tag:ban-schedule
function ScheduleBarCard () {
  const { now } = useApp()
  const view = useScreen<NowView>()
  const tz = view.child.timeZone
  const { current, next } = view.scheduleBar
  if (current !== null) {
    return (
      <section class='card schedule-bar'>
        <span class='window closed'><Icon name='lock' /><b>{WINDOW_NAMES[current.kind]}</b> {formatUntil(current.end, now, tz)}</span>
      </section>
    )
  }
  return (
    <section class='card schedule-bar'>
      <span class='window'>
        <span class='open-mark' role='img' aria-label='Сейчас можно' title='Сейчас можно'>🕒</span>
        {next ? formatUntil(next.start, now, tz) : <span class='muted'>расписание сегодня ничего не закрывает</span>}
      </span>
      {next
        ? <span class='window then' title='потом'><Icon name='next' /><b>{WINDOW_NAMES[next.kind]}</b> до {shortUntil(next.end, now, tz)}</span>
        : null}
    </section>
  )
}

function CategoryLine ({ category }: { category: CategoryNow }) {
  const row = category.row
  return (
    <>
      <span class='grow'>
        <span class='name category'>{category.title}</span>
        {row.dailyShare !== null ? <Budget share={row.dailyShare} tone={row.remaining?.tone ?? 'ok'} /> : null}
        {row.weeklyShare !== null ? <Budget share={row.weeklyShare} tone='week' /> : null}
      </span>
      <RowBadges row={row} />
      <span class='value'>{category.usedTodayMs >= MINUTE ? formatDuration(category.usedTodayMs) : '—'}</span>
    </>
  )
}

const Budget = ({ share, tone }: { share: number, tone: string }) =>
  <span class={`budget ${tone}`}><i style={{ width: `${Math.round(share * 100)}%` }} /></span>

function RowBadges ({ row }: { row: CategoryRow }) {
  const { now } = useApp()
  const tz = useScreen<NowView>().child.timeZone
  return (
    <span class='badges'>
      {row.closed !== null
        ? (
          <span class='badge closed' title={row.closed.until === null ? 'закрыто всегда' : `закрыто ${formatUntil(row.closed.until, now, tz)}`}>
            <Icon name='lock' />{row.closed.until === null ? 'всегда' : shortUntil(row.closed.until, now, tz)}
          </span>
          )
        : null}
      {row.openUntil !== null
        ? <span class='badge open' title={`открыто ${formatUntil(row.openUntil, now, tz)}`}><Icon name='clock' />{shortUntil(row.openUntil, now, tz)}</span>
        : null}
      {row.remaining !== null
        ? (
          <span class={`badge left ${row.remaining.tone} ${row.remaining.burns ? 'burns' : ''}`}
            title={row.remaining.burns ? 'осталось сегодня — сгорит в полночь' : 'осталось сегодня'}>
            <Icon name='hourglass' />{formatDuration(row.remaining.ms)}
          </span>
          )
        : null}
    </span>
  )
}

/** Inside an open category: its apps used today, the longest first; an open app shows its time per device. */
function CategoryApps ({ category, opened, toggle }: { category: CategoryNow, opened: string[], toggle: (key: string) => () => void }) {
  const view = useScreen<NowView>()
  if (view.apps === null) return <p class='rows-note muted small'>Время по приложениям недоступно.</p>
  const apps = view.apps.filter((app) => app.category?.id === category.id && app.ms >= MINUTE).sort((a, b) => b.ms - a.ms)
  if (apps.length === 0) return <p class='rows-note muted small'>Сегодня приложения этой категории не открывали.</p>
  const longest = apps[0].ms
  return (
    <>
      {apps.map((app, index) => {
        const key = `${category.id}/${app.packageName}`
        return (
          <ListRow key={key} depth={category.depth + 1} last={index === apps.length - 1} open={opened.includes(key)} toggle={toggle(key)}
            menu={<AppMenu app={app} />} expanded={<AppDevices app={app} depth={category.depth + 2} />}>
            <AppIcon app={app} />
            <span class='grow'>
              <span class='name'>{app.title}</span>
              <Budget share={app.ms / longest} tone='info' />
            </span>
            <span class='value'>{formatDuration(app.ms)}</span>
          </ListRow>
        )
      })}
    </>
  )
}

function AppDevices ({ app, depth }: { app: AppTime, depth: number }) {
  const view = useScreen<NowView>()
  const name = (deviceId: string) => view.devices.find((device) => device.deviceId === deviceId)?.name ?? 'удалённое устройство'
  return (
    <>
      {Object.entries(app.byDevice).filter(([, ms]) => ms >= MINUTE).sort(([, a], [, b]) => b - a).map(([deviceId, ms]) => (
        <div key={deviceId} class='list-row leaf' style={{ '--depth': depth }}>
          <span class='grow'>{name(deviceId)}</span>
          <span class='value'>{formatDuration(ms)}</span>
        </div>
      ))}
    </>
  )
}

function AppMenu ({ app }: { app: AppTime }) {
  return (
    <RowMenu title={app.title} subtitle={`сегодня ${formatDuration(app.ms)}`}>
      <a class='item' href={appHref(app.packageName)}><span><Icon name='chart' /> Статистика по дням</span>›</a>
      <a class='item' href={appHref(app.packageName)}><span><Icon name='sliders' /> Управлять</span>›</a>
    </RowMenu>
  )
}

/** Context menu of a category: Bonus Budget, Override.Lock, then the way to its days and its settings. */
function CategoryMenu ({ category }: { category: CategoryNow }) {
  const { now } = useApp()
  const view = useScreen<NowView>()
  const [amount, setAmount] = useState(BONUS_DEFAULT)
  const { id, title, row } = category
  const grant = (minutes: number) => () => ({
    key: `grant-${id}-${minutes}`,
    intent: 'grant',
    body: { category: id, minutes },
    done: `+${formatDuration(minutes * MINUTE)} к «${title}»`,
    undo: () => ({ intent: 'grant', body: { category: id, minutes: -minutes } })
  })
  const lockedUntil = category.temporarilyBlocked?.until ?? undefined
  const lock = (until: number | undefined) => ({ intent: 'lock', body: { category: id, until } })
  const unlock = { intent: 'lock', body: { category: id, off: true } }
  return (
    <RowMenu title={title} subtitle={`сегодня ${formatDuration(category.usedTodayMs)} · только на сегодня`}>
      {row.bonusBudget
        ? (
          <>
            <div class='item-label row'>
              <span><Icon name='hourglass' /> Добавить время</span>
              {row.remaining !== null ? <span>осталось {formatDuration(row.remaining.ms)}</span> : null}
            </div>
            <div class='chips grants'>
              {BONUS_PRESETS.map((minutes) => <ActionButton key={minutes} work={grant(minutes)}>+{formatDuration(minutes * MINUTE)}</ActionButton>)}
            </div>
            <div class='chips stepper'>
              <span class='keep-open'>
                <button type='button' class='act' aria-label={`Меньше на ${BONUS_STEP} мин`} disabled={amount <= BONUS_STEP} onClick={() => setAmount(amount - BONUS_STEP)}>−</button>
                <output>+{formatDuration(amount * MINUTE)}</output>
                <button type='button' class='act' aria-label={`Больше на ${BONUS_STEP} мин`} onClick={() => setAmount(amount + BONUS_STEP)}>+</button>
              </span>
              <ActionButton class='primary' work={grant(amount)}>Добавить</ActionButton>
            </div>
          </>
          )
        : null}
      {category.temporarilyBlocked
        ? (
          <ActionButton class='item' work={() => ({ key: `open-${id}`, ...unlock, done: `«${title}» открыта`, undo: () => lock(lockedUntil) })}>
            <span><Icon name='lock' /> Открыть — закрыта {lockedUntil ? formatUntil(lockedUntil, now, view.child.timeZone) : 'до снятия'}</span>
          </ActionButton>
          )
        : (
          <>
            <ActionButton class='item closer' work={() => ({ key: `lock-${id}`, ...lock(view.midnight), done: `«${title}» закрыта до конца дня`, undo: () => unlock })}>
              <span><Icon name='lock' /> Закрыть до конца дня</span>
            </ActionButton>
            <p class='item-note muted small'>Daily Budget не меняется: «{title}» закрыта до полуночи, остаток и добавленное время сгорают с днём.</p>
          </>
          )}
      <hr />
      <a class='item' href={manageCategoryHref(id)}><span><Icon name='chart' /> Статистика по дням</span>›</a>
      <a class='item' href={manageCategoryHref(id)}><span><Icon name='sliders' /> Управлять</span>›</a>
    </RowMenu>
  )
}

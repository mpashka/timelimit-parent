import { useState } from 'preact/hooks'
import type { CategoryNow, CategoryRow, NowView } from './api.ts'
import { AppIcon, NewAppRow } from './apps.tsx'
import { formatDuration, formatUntil, shortUntil } from './format.ts'
import { manageCategoryHref } from './category.tsx'
import { statsHref, WeekStrip } from './day-stats.tsx'
import { Icon } from './icons.tsx'
import { ActionButton, Budget, ListRow, RowMenu, useApp, useOpened, useScreen } from './ui.tsx'
import { AppTimeRow, deviceName, UnlockChips } from './view-apps.tsx'
import { WINDOW_NAMES } from '../shared/schedules.ts'

// @tag:category-tree

const MINUTE = 60000
const BONUS_PRESETS = [5, 30, 60]
const BONUS_STEP = 5
const BONUS_DEFAULT = 15

/** View.Categories: what is on now, then the category tree with today's time; everything to do is in the ⋮ of a row. */
export function ViewCategories () {
  const view = useScreen<NowView>()
  const [opened, toggle] = useOpened()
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
      <UnsortedNotice />
      {view.newApps.map((app) => <NewAppRow key={app.packageName} app={app} categories={roots.map(({ id, title }) => ({ id, title }))} />)}
      <section class='list rows'>
        {view.categories.map((category) => (
          <ListRow key={category.id} depth={category.depth} last={lastOfSiblings(category)} open={opened(category.id)} toggle={toggle(category.id)}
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

/** Until a tablet is connected there is nothing to limit, and that is the first thing to say. */
function ChildDevices () {
  return (
    <section class='card'>
      <p><b>Детский планшет ещё не подключён</b> — пока ограничивать нечего.</p>
      <button type='button' class='primary wide act' onClick={() => { location.hash = '#/manage/devices/add' }}>Подключить планшет</button>
    </section>
  )
}

/** Unsorted is meant to stay empty: whatever lands there waits for a parent, and the notice leads to sorting it. */
function UnsortedNotice () {
  const view = useScreen<NowView>()
  const unsorted = view.categories.find((category) => category.id === view.unsortedId)
  if (unsorted === undefined || unsorted.appList.length === 0) return null
  const [first] = unsorted.appList
  return (
    <a class='card notice' href={`#/manage/apps?category=${encodeURIComponent(unsorted.id)}`}>
      <AppIcon app={first} />
      <span class='grow'>
        {unsorted.appList.length === 1
          ? <><b>Новое приложение — {first.title}.</b> Пока в {unsorted.title}.</>
          : <><b>В {unsorted.title} {unsorted.appList.length} приложений</b> — надо рассортировать.</>}
      </span>
      <span class='go'>Разложить ›</span>
    </a>
  )
}

/** The Schedule Bar: the window on now, or 🕒 till the next one and which it is; its ⋮ is about the whole child. */
// @tag:ban-schedule
function ScheduleBarCard () {
  const { now } = useApp()
  const view = useScreen<NowView>()
  const tz = view.child.timeZone
  const { current, next } = view.scheduleBar
  const menu = (
    <RowMenu title={view.child.name} subtitle='всё время ребёнка'>
      <a class='item' href={statsHref('all')}><span><Icon name='chart' /> Статистика по дням</span>›</a>
    </RowMenu>
  )
  if (current !== null) {
    return (
      <section class='card schedule-bar'>
        <span class='window closed'><Icon name='lock' /><b>{WINDOW_NAMES[current.kind]}</b> {formatUntil(current.end, now, tz)}</span>
        {menu}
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
      {menu}
    </section>
  )
}

function CategoryLine ({ category }: { category: CategoryNow }) {
  const row = category.row
  return (
    <>
      <span class='grow'>
        <span class='title-line'>
          <span class='name category'>{category.title}</span>
          <RowBadges row={row} />
        </span>
        {row.dailyShare !== null ? <Budget share={row.dailyShare} tone={row.remaining?.tone ?? 'ok'} /> : null}
        {row.weeklyShare !== null ? <Budget share={row.weeklyShare} tone='week' /> : null}
      </span>
      <span class='value'>
        {category.usedTodayMs >= MINUTE ? formatDuration(category.usedTodayMs) : '—'}
        {category.outsideBudgetMs >= MINUTE ? <small class='outside-budget' title={outsideBudgetText(category)}><Icon name='clock' />{formatDuration(category.outsideBudgetMs)}</small> : null}
      </span>
    </>
  )
}

// @tag:category-time @tag:lift-limits
const outsideBudgetText = (category: CategoryNow): string => `${formatDuration(category.outsideBudgetMs)} без лимита`

/** A remainder that burns with the day — closed past midnight — is not shown: it cannot be spent; the lock's hint names it. */
function RowBadges ({ row }: { row: CategoryRow }) {
  const { now } = useApp()
  const tz = useScreen<NowView>().child.timeZone
  const burnt = row.remaining?.burns === true && row.remaining.ms > 0 ? ` — остаток ${formatDuration(row.remaining.ms)} сгорит с днём` : ''
  return (
    <span class='badges'>
      {row.closed !== null
        ? (
          <span class='badge closed' title={`${row.closed.until === null ? 'закрыто всегда' : `закрыто ${formatUntil(row.closed.until, now, tz)}`}${burnt}`}>
            <Icon name='lock' />{row.closed.until === null ? 'всегда' : shortUntil(row.closed.until, now, tz)}
          </span>
          )
        : null}
      {row.openUntil !== null
        ? <span class='badge open' title={`открыто ${formatUntil(row.openUntil, now, tz)}`}><Icon name='clock' />{shortUntil(row.openUntil, now, tz)}</span>
        : null}
      {row.remaining !== null && (!row.remaining.burns || row.remaining.ms === 0)
        ? <span class={`badge left ${row.remaining.tone}`} title='осталось сегодня'><Icon name='hourglass' />{formatDuration(row.remaining.ms)}</span>
        : null}
    </span>
  )
}

/** Inside an open category: its apps used today, the longest first; an open app shows its time per device. */
function CategoryApps ({ category, opened, toggle }: { category: CategoryNow, opened: (key: string) => boolean, toggle: (key: string) => () => void }) {
  const view = useScreen<NowView>()
  const week = <WeekStrip scope='category' id={category.id} depth={category.depth + 1} />
  if (view.apps === null) return <p class='rows-note muted small'>Время по приложениям недоступно.</p>
  // a DeviceOverride puts an app in this category on some devices only: it brings the time of those
  const apps = view.apps.flatMap((app) => {
    const here = app.devices.filter((item) => item.category?.id === category.id)
    const ms = here.reduce((sum, item) => sum + item.ms, 0)
    return ms >= MINUTE ? [{ app: { ...app, ms, devices: here }, partly: here.length < app.devices.length }] : []
  }).sort((a, b) => b.app.ms - a.app.ms)
  if (apps.length === 0) return <>{week}<p class='rows-note muted small'>Сегодня приложения этой категории не открывали.</p></>
  return (
    <>
      {week}
      {category.outsideBudgetMs >= MINUTE ? <p class='rows-note muted small'>Из них {outsideBudgetText(category)}: открыто на время, Daily Budget их не считал.</p> : null}
      {apps.map(({ app, partly }, index) => {
        const key = `${category.id}/${app.packageName}`
        return (
          <AppTimeRow key={key} app={app} longest={apps[0].app.ms} depth={category.depth + 1} last={index === apps.length - 1} open={opened(key)} toggle={toggle(key)}
            note={partly ? `здесь только на «${app.devices.map((item) => deviceName(view.devices, item.deviceId)).join('», «')}»` : undefined} />
        )
      })}
    </>
  )
}

/** Context menu of a category: Bonus Budget, Override.Unlock, Override.Lock, then the way to its days and its settings. */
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
  const lockOff = { intent: 'lock', body: { category: id, off: true } }
  // @tag:lift-limits
  // limits lifted for the whole child stay open past the category's own end: only that one is ours to undo
  const childOpen = view.child.disableLimitsUntil > now
  const ownOpenUntil = childOpen ? 0 : category.limitsDisabledUntil ?? 0
  const allow = (until: number) => ({ intent: 'allow', body: { category: id, until } })
  return (
    <RowMenu title={title} subtitle={`сегодня ${formatDuration(category.usedTodayMs)}${category.outsideBudgetMs >= MINUTE ? `, из них ${outsideBudgetText(category)}` : ''} · только на сегодня`}>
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
        : row.closed !== null && !category.temporarilyBlocked
          ? <p class='item-note muted small'>Сейчас закрыта расписанием, которое Bonus Budget не пробивает. Открыть сейчас — «Открыть на …».</p>
          : null}
      {category.temporarilyBlocked
        ? (
          <ActionButton class='item' work={() => ({ key: `open-${id}`, ...lockOff, done: `«${title}» открыта`, undo: () => lock(lockedUntil) })}>
            <span><Icon name='lock' /> Открыть — закрыта {lockedUntil ? formatUntil(lockedUntil, now, view.child.timeZone) : 'до снятия'}</span>
          </ActionButton>
          )
        : (
          <>
            <UnlockChips open={(until, preset) => ({
              key: `allow-${id}-${preset}`,
              ...allow(until),
              done: `«${title}» открыта ${formatUntil(until, now, view.child.timeZone)}`,
              undo: () => allow(ownOpenUntil)
            })} />
            <p class='item-note muted small'>Расписания и Daily Budget не действуют, минуты до конца срока Daily Budget не тратят.</p>
            {ownOpenUntil > now
              ? (
                <ActionButton class='item closer' work={() => ({ key: `allow-${id}-off`, ...allow(0), done: `«${title}» снова по правилам`, undo: () => allow(ownOpenUntil) })}>
                  <span><Icon name='clock' /> Закрыть сейчас — открыта {formatUntil(ownOpenUntil, now, view.child.timeZone)}</span>
                </ActionButton>
                )
              : null}
            <ActionButton class='item closer' work={() => ({ key: `lock-${id}`, ...lock(view.midnight), done: `«${title}» закрыта до конца дня`, undo: () => lockOff })}>
              <span><Icon name='lock' /> Закрыть до конца дня</span>
            </ActionButton>
            <p class='item-note muted small'>Daily Budget не меняется: «{title}» закрыта до полуночи, остаток и добавленное время сгорают с днём.</p>
          </>
          )}
      <hr />
      <a class='item' href={statsHref('category', id)}><span><Icon name='chart' /> Статистика по дням</span>›</a>
      <a class='item' href={manageCategoryHref(id)}><span><Icon name='sliders' /> Управлять</span>›</a>
    </RowMenu>
  )
}

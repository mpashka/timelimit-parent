import { useState } from 'preact/hooks'
import type { AppTime, DeviceToday, NowView } from './api.ts'
import { AppIcon, appHref, matchesApp } from './apps.tsx'
import { statsHref, WeekStrip } from './day-stats.tsx'
import { formatDuration, formatUntil, shortUntil } from './format.ts'
import { Icon } from './icons.tsx'
import { ActionButton, Budget, ListRow, RowMenu, ShowMore, useApp, useOpened, useScreen, type Work } from './ui.tsx'

// @tag:app-usage @tag:category-time

const MINUTE = 60000
const UNLOCK_PRESETS = [15, 30, 60]
/** Rows a list shows before «Ещё N · показать». */
export const ROWS_SHOWN = 10

/** The device's name as the parent gave it; a device gone from the family still has its time. */
export const deviceName = (devices: DeviceToday[], deviceId: string): string =>
  devices.find((device) => device.deviceId === deviceId)?.name ?? 'удалённое устройство'

/** «Education; на «Игровой планшет» — Games»: the category, and where a DeviceOverride puts the app elsewhere. */
export function categoryNote (app: AppTime, devices: DeviceToday[]): string {
  const elsewhere = app.devices
    .filter((item) => item.category?.id !== app.category?.id)
    .map((item) => `на «${deviceName(devices, item.deviceId)}» — ${item.category?.title ?? 'без категории'}`)
  return [app.category?.title ?? 'без категории', ...elsewhere].join('; ')
}

/** An app's row with today's time: a grey bar against the longest in the list, for comparison only; open — its time per device. */
export function AppTimeRow ({ app, longest, note, depth = 0, last = false, open, toggle }: {
  app: AppTime, longest: number, note?: string, depth?: number, last?: boolean, open?: boolean, toggle?: () => void
}) {
  return (
    <ListRow depth={depth} last={last} open={open} toggle={toggle} menu={<AppMenu app={app} />} expanded={<AppDevices app={app} depth={depth + 1} />}>
      <AppIcon app={app} />
      <span class='grow'>
        <span class='title-line'>
          <span class='name'>{app.title}</span>
          <AllowanceBadge packageName={app.packageName} />
        </span>
        {note ? <span class='muted small note'>{note}</span> : null}
        <Budget share={longest > 0 ? app.ms / longest : 0} tone='info' />
      </span>
      <span class='value'>{formatDuration(app.ms)}</span>
    </ListRow>
  )
}

function AppDevices ({ app, depth }: { app: AppTime, depth: number }) {
  const view = useScreen<NowView>()
  return (
    <>
      {app.devices.filter((item) => item.ms >= MINUTE).map((item) => (
        <div key={item.deviceId} class='list-row leaf' style={{ '--depth': depth }}>
          <span class='grow'>{deviceName(view.devices, item.deviceId)}</span>
          <span class='value'>{formatDuration(item.ms)}</span>
        </div>
      ))}
      <WeekStrip scope='app' id={app.packageName} depth={depth} />
    </>
  )
}

// @tag:app-allowance
const allowanceUntil = (view: NowView, packageName: string): number | null =>
  view.allowances.find((item) => item.packageName === packageName)?.until ?? null

// @tag:app-allowance
function AllowanceBadge ({ packageName }: { packageName: string }) {
  const { now } = useApp()
  const view = useScreen<NowView>()
  const until = allowanceUntil(view, packageName)
  if (until === null) return null
  return <span class='badges'><span class='badge open' title={`открыто ${formatUntil(until, now, view.child.timeZone)}`}><Icon name='clock' />{shortUntil(until, now, view.child.timeZone)}</span></span>
}

/** Override.Unlock in a Context menu: «Открыть на …» from now or till midnight; `open` makes the work for an end. */
// @tag:lift-limits
export function UnlockChips ({ open }: { open: (until: number, preset: string) => Work }) {
  const { now } = useApp()
  const view = useScreen<NowView>()
  return (
    <>
      <div class='item-label'><span><Icon name='clock' /> Открыть на</span></div>
      <div class='chips grants'>
        {UNLOCK_PRESETS.map((minutes) => <ActionButton key={minutes} work={() => open(now + minutes * MINUTE, String(minutes))}>{formatDuration(minutes * MINUTE)}</ActionButton>)}
        <ActionButton work={() => open(view.midnight, 'day')}>до конца дня</ActionButton>
      </div>
    </>
  )
}

/** Context menu of an app: Override.Unlock of the app alone — the app allowance — then its days and its settings. */
// @tag:app-allowance @tag:lift-limits
export function AppMenu ({ app }: { app: AppTime }) {
  const { now } = useApp()
  const view = useScreen<NowView>()
  const until = allowanceUntil(view, app.packageName)
  const allow = (end: number) => ({ intent: 'app-allow', body: { package: app.packageName, until: end } })
  return (
    <RowMenu title={app.title} subtitle={`сегодня ${formatDuration(app.ms)}${until === null ? '' : ` · открыто ${formatUntil(until, now, view.child.timeZone)}`}`}>
      <UnlockChips open={(end, preset) => ({
        key: `allow-${app.packageName}-${preset}`,
        ...allow(end),
        done: `${app.title} открыто ${formatUntil(end, now, view.child.timeZone)}`,
        undo: () => allow(until ?? 0)
      })} />
      <p class='item-note muted small'>Лимиты и расписания на {app.title} не действуют.</p>
      {until !== null
        ? (
          <ActionButton class='item closer' work={() => ({ key: `allow-${app.packageName}-off`, ...allow(0), done: `${app.title} снова по правилам`, undo: () => allow(until) })}>
            <span><Icon name='lock' /> Закрыть сейчас</span>
          </ActionButton>
          )
        : null}
      <hr />
      <a class='item' href={statsHref('app', app.packageName)}><span><Icon name='chart' /> Статистика по дням</span>›</a>
      <a class='item' href={appHref(app.packageName)}><span><Icon name='sliders' /> Управлять</span>›</a>
    </RowMenu>
  )
}

/** An app as seen on one device: its time and its category there. */
const onDevice = (app: AppTime, deviceId: string): AppTime | null => {
  const here = app.devices.find((item) => item.deviceId === deviceId)
  return here === undefined ? null : { ...app, ms: here.ms, category: here.category, devices: [here] }
}

/** View.Apps: every app used today, the longest first; search and a device to narrow it, the tail behind «Ещё N». */
export function ViewApps () {
  const view = useScreen<NowView>()
  const [query, setQuery] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [all, setAll] = useState(false)
  const [opened, toggle] = useOpened()
  const found = matchesApp(query)
  const apps = (view.apps ?? [])
    .flatMap((app) => {
      const shown = deviceId === '' ? app : onDevice(app, deviceId)
      return shown !== null && found(shown) ? [shown] : []
    })
    .sort((a, b) => b.ms - a.ms)
  const searching = query.trim() !== ''
  const shown = all || searching ? apps : apps.filter((app) => app.ms >= MINUTE).slice(0, ROWS_SHOWN)
  const total = apps.reduce((sum, app) => sum + app.ms, 0)
  return (
    <>
      <section class='list-head'>
        <div>
          <div class='muted small'>{deviceId === '' ? 'Все приложения' : deviceName(view.devices, deviceId)} · сегодня</div>
          <div class='big'>{formatDuration(total)}</div>
        </div>
        <a href='#/manage/apps'>Управлять ›</a>
      </section>
      <div class='filters'>
        <input type='search' class='search' placeholder='Найти приложение' aria-label='Найти приложение' value={query} onInput={(event) => setQuery(event.currentTarget.value)} />
        {view.devices.length > 1
          ? (
            <select aria-label='Устройство' value={deviceId} onChange={(event) => setDeviceId(event.currentTarget.value)}>
              <option value=''>Все устройства</option>
              {view.devices.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.name}</option>)}
            </select>
            )
          : null}
      </div>
      {view.apps === null
        ? <p class='muted small'>Время по приложениям недоступно: {view.appUsageProblem}</p>
        : (
          <section class='list rows'>
            {shown.length === 0 ? <p class='rows-note muted small'>{searching ? 'Ничего не нашлось.' : 'Сегодня приложения не открывали.'}</p> : null}
            {shown.map((app) => (
              <AppTimeRow key={app.packageName} app={app} longest={apps[0].ms} note={categoryNote(app, view.devices)}
                open={opened(app.packageName)} toggle={deviceId === '' ? toggle(app.packageName) : undefined} />
            ))}
            <ShowMore hidden={apps.length - shown.length} show={() => setAll(true)} />
          </section>
          )}
    </>
  )
}

/** View.Devices.Apps: the apps of one device, chosen at the top, with their category on that device. */
export function ViewDeviceApps ({ deviceId }: { deviceId: string | null }) {
  const view = useScreen<NowView>()
  const [all, setAll] = useState(false)
  const device = view.devices.find((item) => item.deviceId === deviceId) ?? view.devices[0]
  if (device === undefined) return <p class='muted'>У ребёнка нет устройств.</p>
  const apps = (device.categories ?? []).flatMap((group) => group.apps.map((app) => ({ app: { ...app, category: group.category }, override: app.override, shared: app.category })))
    .sort((a, b) => b.app.ms - a.app.ms)
  const shown = all ? apps : apps.filter(({ app }) => app.ms >= MINUTE).slice(0, ROWS_SHOWN)
  return (
    <>
      <div class='segmented device-switch' role='tablist' aria-label='Устройство'>
        {view.devices.map((item) => (
          <a key={item.deviceId} role='tab' aria-selected={item.deviceId === device.deviceId} href={`#/view/devices/apps/${encodeURIComponent(item.deviceId)}`}>{item.name}</a>
        ))}
      </div>
      <section class='list-head'>
        <div>
          <div class='muted small'>{device.name} · сегодня</div>
          <div class='big'>{formatDuration(device.status.todayMs ?? 0)}</div>
        </div>
        <a href='#/manage/devices'>Управлять ›</a>
      </section>
      {device.categories === null
        ? <p class='muted small'>Время по приложениям недоступно: {view.appUsageProblem}</p>
        : (
          <section class='list rows'>
            {shown.length === 0 ? <p class='rows-note muted small'>Сегодня на этом устройстве приложения не открывали.</p> : null}
            {shown.map(({ app, override, shared }) => (
              <AppTimeRow key={app.packageName} app={app} longest={apps[0].app.ms}
                note={override ? `${app.category?.title ?? 'без категории'} только здесь; везде — ${shared?.title ?? 'без категории'}` : app.category?.title ?? 'без категории'} />
            ))}
            <ShowMore hidden={apps.length - shown.length} show={() => setAll(true)} />
          </section>
          )}
    </>
  )
}

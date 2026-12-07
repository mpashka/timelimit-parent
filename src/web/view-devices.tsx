import type { DeviceCategoryTime, DeviceToday, NowView } from './api.ts'
import { manageCategoryHref } from './category.tsx'
import { statsHref, WeekStrip } from './day-stats.tsx'
import { clockOf, formatDuration } from './format.ts'
import { Icon } from './icons.tsx'
import { Budget, ListRow, RowMenu, useOpened, useScreen } from './ui.tsx'
import { AppTimeRow } from './view-apps.tsx'

// @tag:device-state @tag:category-time

const MINUTE = 60000

/** View.Devices: each device with today's time; open — its categories on it, a category — its apps there. */
export function ViewDevices () {
  const view = useScreen<NowView>()
  const [opened, toggle] = useOpened()
  const total = view.devices.reduce((sum, device) => sum + (device.status.todayMs ?? 0), 0)
  return (
    <>
      <section class='list-head'>
        <div>
          <div class='muted small'>Все устройства · сегодня</div>
          <div class='big'>{formatDuration(total)}</div>
        </div>
        <a href='#/manage/devices'>Управлять ›</a>
      </section>
      <Legend />
      <section class='list rows'>
        {view.devices.length === 0 ? <p class='rows-note muted small'>У ребёнка нет устройств.</p> : null}
        {view.devices.map((device) => (
          <ListRow key={device.deviceId} open={opened(device.deviceId)} toggle={toggle(device.deviceId)} menu={<DeviceMenu device={device} />}
            expanded={<DeviceCategories device={device} opened={opened} toggle={toggle} />}>
            <DeviceLine device={device} />
          </ListRow>
        ))}
      </section>
      {view.appUsageProblem ? <p class='muted small'>Время по приложениям недоступно: {view.appUsageProblem}</p> : null}
    </>
  )
}

/** What the dot and the bare clock mean, told once with a device of the list when one is offline. */
function Legend () {
  const view = useScreen<NowView>()
  const seen = view.devices.find((device) => !device.status.online && device.status.seen !== null)?.status.seen ?? null
  return (
    <p class='legend muted small'>
      <i class='dot on' aria-hidden='true' /> в сети
      {seen !== null ? <> · <i class='dot' aria-hidden='true' /> с {clockOf(seen)} — не в сети с {clockOf(seen)}</> : null}
    </p>
  )
}

/** In the network — a green dot; not — a grey one and since when, the clock alone. */
function DeviceLine ({ device }: { device: DeviceToday }) {
  const { online, seen, todayMs } = device.status
  return (
    <>
      <i class={online ? 'dot on' : 'dot'} role='img' aria-label={online ? 'в сети' : 'не в сети'} />
      <span class='grow'>
        <span class='title-line'>
          <span class='name category'>{device.name}</span>
          {!online && seen !== null ? <span class='muted small' title={`не в сети с ${clockOf(seen)}`}>с {clockOf(seen)}</span> : null}
        </span>
      </span>
      <span class='value'>{todayMs === null ? '—' : formatDuration(todayMs)}</span>
    </>
  )
}

function DeviceMenu ({ device }: { device: DeviceToday }) {
  return (
    <RowMenu title={device.name} subtitle={`сегодня ${formatDuration(device.status.todayMs ?? 0)}`}>
      <a class='item' href={`#/view/devices/apps/${encodeURIComponent(device.deviceId)}`}><span><Icon name='apps' /> Приложения устройства</span>›</a>
      <a class='item' href={statsHref('device', device.deviceId)}><span><Icon name='chart' /> Статистика по дням</span>›</a>
      <a class='item' href='#/manage/devices'><span><Icon name='sliders' /> Управлять</span>›</a>
    </RowMenu>
  )
}

function DeviceCategories ({ device, opened, toggle }: { device: DeviceToday, opened: (key: string) => boolean, toggle: (key: string) => () => void }) {
  const view = useScreen<NowView>()
  const week = <WeekStrip scope='device' id={device.deviceId} depth={1} />
  if (device.categories === null) return <p class='rows-note muted small'>Время по приложениям недоступно.</p>
  const groups = device.categories.filter((group) => group.ms >= MINUTE).map((group) => ({ ...group, apps: group.apps.filter((app) => app.ms >= MINUTE) }))
  if (groups.length === 0) return <>{week}<p class='rows-note muted small'>Сегодня на этом устройстве приложения не открывали.</p></>
  const longest = groups[0].ms
  const parentOf = (group: DeviceCategoryTime) => {
    const parentId = view.categories.find((category) => category.id === group.category?.id)?.parentId ?? null
    return view.categories.find((category) => category.id === parentId)?.title ?? null
  }
  return (
    <>
      {week}
      {groups.map((group, index) => {
        const key = `${device.deviceId}/${group.category?.id ?? ''}`
        const parent = parentOf(group)
        return (
          <ListRow key={key} depth={1} last={index === groups.length - 1} open={opened(key)} toggle={toggle(key)}
            menu={<CategoryMenu group={group} device={device} />}
            expanded={group.apps.map((app, place) => (
              <AppTimeRow key={app.packageName} app={app} longest={group.apps[0].ms} depth={2} last={place === group.apps.length - 1}
                note={app.override ? `в «${group.category?.title ?? 'без категории'}» только здесь` : undefined} />
            ))}>
            <span class='grow'>
              <span class='title-line'>
                <span class='name category'>{group.category?.title ?? 'Без категории'}</span>
                {parent !== null ? <span class='muted small'>в {parent}</span> : null}
              </span>
              <Budget share={longest > 0 ? group.ms / longest : 0} tone='info' />
            </span>
            <span class='value'>{formatDuration(group.ms)}</span>
          </ListRow>
        )
      })}
    </>
  )
}

function CategoryMenu ({ group, device }: { group: DeviceCategoryTime, device: DeviceToday }) {
  const title = group.category?.title ?? 'Без категории'
  return (
    <RowMenu title={title} subtitle={`${device.name} · сегодня ${formatDuration(group.ms)}`}>
      {group.category !== null
        ? (
          <>
            <a class='item' href={statsHref('category', group.category.id)}><span><Icon name='chart' /> Статистика по дням</span>›</a>
            <a class='item' href={manageCategoryHref(group.category.id)}><span><Icon name='sliders' /> Управлять</span>›</a>
          </>
          )
        : <a class='item' href={statsHref('device', device.deviceId)}><span><Icon name='chart' /> Статистика устройства по дням</span>›</a>}
    </RowMenu>
  )
}

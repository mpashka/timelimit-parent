// @tag:category-time @tag:day-stats @tag:app-usage
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { usageDays } from '../src/core/apps.ts'
import type { FamilyState } from '../src/core/state.ts'
import { buildView, type ViewContext } from '../src/bff/views.ts'
import { sumBy, sumByDay, weekdayOf } from '../src/shared/usage.ts'
import { fixtureState, moscow } from './helpers.ts'

const MINUTE = 60000
const MONDAY = 20710
const NOW = moscow(14, 18, 20)

const usage = (items: Array<[deviceId: string, packageName: string, minutes: number, day?: number]>) =>
  ({ items: items.map(([deviceId, packageName, minutes, day = MONDAY]) => ({ deviceId, packageName, day, ms: minutes * MINUTE })) })

const view = <T>(name: string, state: FamilyState, appUsage: ViewContext['appUsage']): T =>
  buildView(name, { state, now: NOW, childId: 'child1', serverUrl: '', signedInUserId: 'parnt1', appUsage }) as T

const withApps = (state: FamilyState, categoryId: string, ...apps: string[]): FamilyState => {
  state.categories[categoryId].apps.push(...apps)
  return state
}

type Grouped = Array<{ category: { id: string } | null, ms: number, apps: Array<{ packageName: string, ms: number, override: boolean }> }>
interface NowDevices { devices: Array<{ deviceId: string, categories: Grouped }> }

const groupsOf = (now: NowDevices, deviceId: string) => now.devices.find((device) => device.deviceId === deviceId)!.categories
  .map((group) => [group.category?.id ?? null, group.ms / MINUTE, group.apps.map((app) => [app.packageName, app.ms / MINUTE, app.override])])

test('a category on a device takes the time of its apps there; a DeviceOverride counts the app where it puts it', () => {
  const state = withApps(fixtureState(), 'games1', 'org.school@devC01')
  const now = view<NowDevices>('now', state, usage([
    ['devC01', 'com.game', 30], ['devC01', 'org.school', 10], ['devC02', 'org.school', 20], ['devC02', 'com.google.android.youtube', 5]
  ]))
  assert.deepEqual(groupsOf(now, 'devC01'), [['games1', 40, [['com.game', 30, false], ['org.school', 10, true]]]])
  assert.deepEqual(groupsOf(now, 'devC02'), [['study1', 20, [['org.school', 20, false]]], ['yt0001', 5, [['com.google.android.youtube', 5, false]]]])
})

test('an app without a category is counted where the tablet counts it: the category of .dummy.system_image, else Unsorted', () => {
  const maps = usage([['devC01', 'com.google.android.apps.maps', 84]])
  const categoryOfMaps = (state: FamilyState) =>
    view<{ apps: Array<{ category: { id: string } | null }> }>('now', state, maps).apps[0].category?.id ?? null
  const unsorted = (state: FamilyState) => {
    state.users.data.find((user) => user.id === 'child1')!.categoryForNotAssignedApps = 'games1'
    return state
  }
  assert.equal(categoryOfMaps(withApps(unsorted(fixtureState()), 'allow1', '.dummy.system_image')), 'allow1')
  assert.equal(categoryOfMaps(unsorted(fixtureState())), 'games1')
  assert.equal(categoryOfMaps(fixtureState()), null)
  const apps = view<{ other: unknown[], categories: Array<{ id: string, apps: Array<{ packageName: string }> }> }>('apps', withApps(fixtureState(), 'allow1', '.dummy.system_image'), maps)
  assert.deepEqual(apps.other, [], 'not «Вне категорий» any more')
  assert.ok(apps.categories.find((category) => category.id === 'allow1')!.apps.some((app) => app.packageName === 'com.google.android.apps.maps'))
})

test('days are summed one way: weekdays leave Saturday and Sunday out, and the breakdown adds up to the total', () => {
  assert.equal(weekdayOf(MONDAY), 0)
  const { items } = usage([
    ['devC01', 'com.game', 30, MONDAY - 2], ['devC01', 'com.game', 20, MONDAY - 1], ['devC01', 'com.game', 15, MONDAY],
    ['devC02', 'com.game', 5, MONDAY], ['devC02', 'org.school', 40, MONDAY - 3], ['devC02', 'org.school', 40, MONDAY - 9]
  ])
  const week = sumByDay(items, { fromDay: MONDAY - 6, toDay: MONDAY, kind: 'weekdays' })
  assert.deepEqual(week.days.map((day) => day.ms / MINUTE), [0, 0, 0, 40, 20])
  assert.equal(week.totalMs, 60 * MINUTE)
  assert.deepEqual(sumBy(week.items, (item) => item.deviceId).map(({ key, ms }) => [key, ms / MINUTE]), [['devC02', 45], ['devC01', 15]])
  assert.deepEqual(sumByDay(items, { fromDay: MONDAY - 6, toDay: MONDAY, kind: 'weekend' }).days.map((day) => day.ms / MINUTE), [30, 20])
})

test('statistics: thirty days back, each item with the category it was counted in on its device', () => {
  const state = withApps(fixtureState(), 'games1', 'org.school@devC01')
  const { toDay } = usageDays(state, 'child1', NOW)
  const stats = view<{ fromDay: number, usage: Array<{ deviceId: string, day: number, categoryId: string | null }> }>('stats', state,
    usage([['devC01', 'org.school', 10, toDay], ['devC02', 'org.school', 10, toDay - 29], ['devC02', 'org.school', 10, toDay - 30]]))
  assert.equal(stats.fromDay, toDay - 29)
  assert.deepEqual(stats.usage.map((item) => [item.deviceId, item.categoryId]), [['devC01', 'games1'], ['devC02', 'study1']])
})

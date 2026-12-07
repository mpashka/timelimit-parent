import type { AppUsageItem, LaunchableAppItem } from './api.ts'
import { ParentConsoleError } from './errors.ts'
import type { FamilyState } from './state.ts'
import { childCategories } from './state.ts'
import { localTime } from '../shared/time.ts'

// @tag:app-usage @tag:app-rule @tag:new-app @tag:device-state

export const ONLINE_MS = 2 * 60_000
export const USAGE_DAYS = 7
/** How far back the sync server keeps time per app. */
export const STATS_DAYS = 30

/** The days a view of app time covers: the child's today and the `length - 1` before it. */
export function usageDays (state: FamilyState, childId: string, now: number, length = USAGE_DAYS): { fromDay: number, toDay: number } {
  const child = state.users.data.find((user) => user.id === childId)
  if (!child) throw new ParentConsoleError(`no user with id ${childId}`)
  const toDay = localTime(now, child.timeZone).dayOfEpoch
  return { fromDay: toDay - length + 1, toDay }
}

/**
 * A name and an icon of an app from outside the sync status: Google Play or what a tablet reported
 * (docs/specification/protocol-new-ui.md §9). `icon` is the address the host serves the icon at.
 */
// @tag:app-icon
export interface AppLabel { title?: string, icon?: string }
export type AppLabels = ReadonlyMap<string, AppLabel>

/** Google Play before the tablet, field by field: an app Play knows takes both its name and its icon from there. */
export function mergeAppLabels (play: AppLabels, tablet: AppLabels): Map<string, AppLabel> {
  const merged = new Map<string, AppLabel>()
  for (const packageName of new Set([...play.keys(), ...tablet.keys()])) {
    const fromPlay = play.get(packageName)
    const fromTablet = tablet.get(packageName)
    merged.set(packageName, { title: fromPlay?.title || fromTablet?.title || undefined, icon: fromPlay?.icon ?? fromTablet?.icon })
  }
  return merged
}

/**
 * The name to show for a package: from `labels` (Play, then the tablet), then the title a new app
 * arrived with, and only then the package name — the full app list is encrypted and we decided not
 * to read it (docs/implementation/app-list-crypto.md).
 */
export function appTitle (state: FamilyState, packageName: string, labels: AppLabels): string {
  const labelled = labels.get(packageName)?.title
  if (labelled) return labelled
  for (const user of state.users.data) {
    const found = user.newApps?.find((app) => app.packageName === packageName)
    if (found && found.title !== '') return found.title
  }
  for (const item of Object.values(state.installedApps)) {
    const found = item.apps.find((app) => app.packageName === packageName)
    if (found) return found.title
  }
  return packageName
}

/**
 * Packages with an icon on the home screen of any of these tablets; the rest are service packages —
 * mostly the firmware's own, and the list hides them unless they have time.
 */
// @tag:app-service
// ponytail: «no home-screen icon» stands in for «system app»; a real FLAG_SYSTEM mark needs a field in the
// protocol. The sync's own isLaunchable is no help: the app list travels encrypted and installedApps is empty
export function launchablePackages (launchable: LaunchableAppItem[], deviceIds: Iterable<string>): Set<string> {
  const asked = new Set(deviceIds)
  return new Set(launchable.filter((item) => asked.has(item.deviceId)).map((item) => item.packageName))
}

const SECTION_HINTS: Record<string, RegExp> = {
  game: /игр|game/i,
  video: /видео|video|youtube/i,
  audio: /музык|audio|music/i,
  social: /общен|social|чат/i
}

/** «В Игры» on a new app: the store section named by the tablet, matched against the family's own category titles. */
export function guessCategory (state: FamilyState, childId: string, section: string): string | null {
  const hint = SECTION_HINTS[section]
  if (!hint) return null
  return childCategories(state, childId).find((category) => hint.test(category.base.title))?.id ?? null
}

/** An app assigned on one tablet only; on that tablet it wins over the shared assignment (Android `AppSpecifier.kt`). */
export const deviceSpecifier = (packageName: string, deviceId: string): string => `${packageName}@${deviceId}`

export function categoryOfApp (state: FamilyState, childId: string, packageName: string): { id: string, title: string } | null {
  const found = childCategories(state, childId).find((category) => category.apps.includes(packageName))
  return found ? { id: found.id, title: found.base.title } : null
}

/** The pseudo-package a parent puts in a category to give it every system-image app without a category of its own (Android `DummyApps.kt`). */
export const SYSTEM_IMAGE_PACKAGE = '.dummy.system_image'

/**
 * The category a tablet counts an app in: its DeviceOverride on `deviceId`, its own category, then
 * for an app without one the category of `SYSTEM_IMAGE_PACKAGE`, then Unsorted
 * (Android `AppBaseHandling.kt:132-165`).
 */
// @tag:category-time
// ponytail: whether an app is in the system image (FLAG_SYSTEM) never leaves the tablet, so an app without a
// category is taken for a system one while SYSTEM_IMAGE_PACKAGE has a category. The child's own app without
// one is really in Unsorted — closed there, so it has next to no time to misplace; exact once the tablet reports the flag
export function effectiveCategory (state: FamilyState, childId: string, packageName: string, deviceId?: string): { id: string, title: string } | null {
  const own = (deviceId === undefined ? null : categoryOfApp(state, childId, deviceSpecifier(packageName, deviceId))) ??
    categoryOfApp(state, childId, packageName) ??
    categoryOfApp(state, childId, SYSTEM_IMAGE_PACKAGE)
  if (own !== null) return own
  const unsorted = state.categories[state.users.data.find((user) => user.id === childId)?.categoryForNotAssignedApps ?? '']
  return unsorted?.base?.childId === childId ? { id: unsorted.id, title: unsorted.base.title } : null
}

/** One app's time on one device and the category it is counted in there. */
export interface DeviceTime { deviceId: string, ms: number, category: { id: string, title: string } | null }

/** `category` — where the app is counted on a device without a DeviceOverride; `devices` — the longest first. */
export interface AppTime { packageName: string, title: string, ms: number, devices: DeviceTime[], category: { id: string, title: string } | null }

/** Time per app, summed over the child's tablets and kept per tablet, for the given days, the longest first. */
export function appTimes (state: FamilyState, childId: string, usage: AppUsageItem[], fromDay: number, toDay: number, labels: AppLabels): AppTime[] {
  const byApp = new Map<string, Record<string, number>>()
  for (const item of usage) {
    if (item.day < fromDay || item.day > toDay || item.ms <= 0) continue
    const byDevice = byApp.get(item.packageName) ?? {}
    byDevice[item.deviceId] = (byDevice[item.deviceId] ?? 0) + item.ms
    byApp.set(item.packageName, byDevice)
  }
  return [...byApp.entries()]
    .map(([packageName, byDevice]) => ({
      packageName,
      title: appTitle(state, packageName, labels),
      ms: Object.values(byDevice).reduce((sum, ms) => sum + ms, 0),
      devices: Object.entries(byDevice)
        .map(([deviceId, ms]) => ({ deviceId, ms, category: effectiveCategory(state, childId, packageName, deviceId) }))
        .sort((a, b) => b.ms - a.ms),
      category: effectiveCategory(state, childId, packageName)
    }))
    .sort((a, b) => b.ms - a.ms)
}

/** The time of a category on one device: the apps counted in it there. The server keeps category time only for all devices together. */
export interface DeviceCategoryTime<T> {
  category: { id: string, title: string } | null
  ms: number
  /** `override` — the app is in this category on this device only (DeviceOverride). */
  apps: Array<T & { ms: number, override: boolean }>
}

/** What a device was used for: its categories, each the sum of its apps on that device, the longest first. */
// @tag:category-time
export function deviceCategoryTimes<T extends AppTime> (apps: T[], deviceId: string): Array<DeviceCategoryTime<T>> {
  const groups = new Map<string, DeviceCategoryTime<T>>()
  for (const app of apps) {
    const here = app.devices.find((item) => item.deviceId === deviceId)
    if (here === undefined) continue
    const key = here.category?.id ?? ''
    const group = groups.get(key) ?? { category: here.category, ms: 0, apps: [] }
    group.ms += here.ms
    group.apps.push({ ...app, ms: here.ms, override: here.category?.id !== app.category?.id })
    groups.set(key, group)
  }
  return [...groups.values()]
    .map((group) => ({ ...group, apps: group.apps.sort((a, b) => b.ms - a.ms) }))
    .sort((a, b) => b.ms - a.ms)
}

/** The package an app specifier names: `pkg`, `pkg@device` (one tablet) or `pkg:activity`. */
export const packageOf = (specifier: string): string => specifier.split(/[@:]/)[0]

export function newApps (state: FamilyState, childId: string, labels: AppLabels) {
  const child = state.users.data.find((user) => user.id === childId)
  const names = new Map(state.devices.data.map((device) => [device.deviceId, device.name]))
  return (child?.newApps ?? []).map((app) => ({
    ...app,
    title: appTitle(state, app.packageName, labels),
    device: names.get(app.deviceId) ?? '',
    guess: guessCategory(state, childId, app.section)
  }))
}

export function deviceStatus (state: FamilyState, deviceId: string, now: number, usage: AppUsageItem[] | null, today: number, labels: AppLabels) {
  const known = state.deviceStates?.find((item) => item.deviceId === deviceId)
  return {
    online: known !== undefined && now - known.seen < ONLINE_MS,
    seen: known?.seen ?? null,
    app: known && known.app !== '' ? appTitle(state, known.app, labels) : null,
    todayMs: usage === null ? null : usage.filter((item) => item.deviceId === deviceId && item.day === today).reduce((sum, item) => sum + item.ms, 0)
  }
}

/** Everything the card of one app shows: its category, on each tablet too, its own rule, the allowance; its time is in View. */
export function appCard (state: FamilyState, childId: string, packageName: string, now: number, labels: AppLabels) {
  const child = state.users.data.find((user) => user.id === childId)
  if (!child) throw new ParentConsoleError(`no user with id ${childId}`)
  const devices = state.devices.data.filter((device) => device.currentUserId === childId).map((device) => ({
    deviceId: device.deviceId,
    name: device.name,
    category: categoryOfApp(state, childId, deviceSpecifier(packageName, device.deviceId))
  }))
  const rule = child.appRules?.find((item) => item.packageName === packageName) ?? null
  const allowance = child.appAllowances?.find((item) => item.packageName === packageName && item.until > now) ?? null
  return {
    packageName,
    title: appTitle(state, packageName, labels),
    isNew: child.newApps?.some((app) => app.packageName === packageName) ?? false,
    category: effectiveCategory(state, childId, packageName),
    categories: childCategories(state, childId).map((category) => ({ id: category.id, title: category.base.title })),
    devices,
    rule: rule === null ? null : { days: rule.days, limitMinutes: rule.limitMinutes, hidden: rule.hidden },
    allowanceUntil: allowance?.until ?? null
  }
}

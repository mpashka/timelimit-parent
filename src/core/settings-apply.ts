import type { SettingsApplyDevice } from './api.ts'
import { ParentConsoleError } from './errors.ts'
import { generateId } from './ids.ts'
import { blockCategory, restoreTemporaryBlocks, setUrlFilter } from './operations.ts'
import { findDevice } from './overview.ts'
import { type ParentAction, type PingEvent, SETTINGS_APPLY_STATUS_API_LEVEL, type UrlFilter } from './protocol.ts'
import type { DeviceAction, KeyValueStorage, SyncClient } from './session.ts'
import { childCategories, type FamilyState, type User } from './state.ts'

// @tag:settings-apply

export const SESSION_CATEGORY_TITLE = 'Школа: сеанс'

export interface SettingsSnapshot {
  settingsStamp: string
  childId: string
  sessionCategoryId: string
  deviceIds: string[]
  /** `alreadyBlocked`: blocked with no end before us, so these settings did not touch it. */
  categories: Array<{ id: string, title: string, alreadyBlocked: boolean, base: { tempBlocked: boolean, tempBlockTime: number } }>
  urlFilter: { before: UrlFilter | null, applied: UrlFilter }
  /** `<package>@<deviceId>` records put into the session category and the category each was in before. */
  apps: Array<{ app: string, previousCategoryId: string | null }>
}

export type SettingsAction = ParentAction | DeviceAction

/** `counter` — the last number handed out; `last` — the last settings the server accepted; `active` — not given back yet. */
interface StampCounter { counter: number, last: string | null, active: string | null }

const COUNTER_KEY = 'settingsApply'
const snapshotKey = (settingsStamp: string) => `settingsApply-${settingsStamp}`
const NO_FILTER: UrlFilter = { enabled: false, allow: [], block: [] }

const ping = (deviceId: string, event: PingEvent, token: string): DeviceAction => ({ appLogic: { type: 'PING', deviceId, event, token } })
const childDeviceIds = (state: FamilyState, childId: string): string[] =>
  state.devices.data.filter((device) => device.currentUserId === childId).map((device) => device.deviceId)
const blockedWithoutEnd = (base: { tempBlocked: boolean, tempBlockTime: number }): boolean => base.tempBlocked && base.tempBlockTime === 0
const sameFilter = (a: UrlFilter | null, b: UrlFilter): boolean =>
  a !== null && a.enabled === b.enabled && JSON.stringify(a.allow) === JSON.stringify(b.allow) && JSON.stringify(a.block) === JSON.stringify(b.block)

function requireConfirmingServer (state: FamilyState): void {
  if (state.apiLevel < SETTINGS_APPLY_STATUS_API_LEVEL) {
    throw new ParentConsoleError(
      `the server has apiLevel ${state.apiLevel}, confirming settings needs ${SETTINGS_APPLY_STATUS_API_LEVEL}: nobody could tell whether the devices hold them`,
      'deploy the sync server with /parent/get-settings-apply-status (branch new-ui of timelimit-server)'
    )
  }
}

function requireStamp (settingsStamp: string): string {
  if (!/^\d{6}$/.test(settingsStamp)) throw new ParentConsoleError(`"${settingsStamp}" is not a settingsStamp`, 'it is the six-digit number printed by `lock --only`, e.g. 000042')
  return settingsStamp
}

/** `com.app@SNX1e6` or `com.app@Tablet name` → `com.app@SNX1e6`; a bare package is refused, so a closed tablet stays closed entirely. */
function appRecord (state: FamilyState, child: User, entry: string): string {
  const [packageName, deviceQuery, ...rest] = entry.split('@')
  if (!packageName || rest.length > 0 || !deviceQuery) throw new ParentConsoleError(`bad app "${entry}"`, 'write <package>@<device>, e.g. com.duolingo@SNX1e6; a package without a device is not allowed')
  const device = findDevice(state, deviceQuery)
  if (device.currentUserId !== child.id) {
    throw new ParentConsoleError(`device ${device.deviceId} (${device.name}) is not ${child.name}'s`, 'name a device of the child, see `device list`')
  }
  return `${packageName}@${device.deviceId}`
}

/** One batch: clear old answers → block every other category → session apps → url filter → ping. */
export function planSettingsApply ({ state, child, apps, urls, settingsStamp }: {
  state: FamilyState, child: User, apps: string[], urls: string[], settingsStamp: string
}): { actions: SettingsAction[], snapshot: SettingsSnapshot } {
  requireConfirmingServer(state)
  const categories = childCategories(state, child.id)
  const session = categories.find((c) => c.base.title === SESSION_CATEGORY_TITLE)
  if (session !== undefined && categories.some((c) => c.id === session.base.parentCategoryId)) {
    throw new ParentConsoleError(
      `the category "${SESSION_CATEGORY_TITLE}" is not a root category (it has a parent): blocking it would block its parent`,
      `move "${SESSION_CATEGORY_TITLE}" to the top level (it must be a root category) or rename it`
    )
  }
  const sessionCategoryId = session?.id ?? generateId()
  const others = categories.filter((c) => c.id !== sessionCategoryId)
  const records = [...new Set(apps.map((entry) => appRecord(state, child, entry)))]
  const deviceIds = childDeviceIds(state, child.id)
  const urlFilter: UrlFilter = { enabled: true, allow: urls, block: ['*'] }

  const sessionCategory: ParentAction[] = session === undefined
    ? [{ type: 'CREATE_CATEGORY', childId: child.id, categoryId: sessionCategoryId, title: SESSION_CATEGORY_TITLE }]
    : session.base.tempBlocked ? blockCategory({ category: session, blocked: false }) : []
  const actions: SettingsAction[] = [
    ...deviceIds.map((id) => ping(id, 'clear', settingsStamp)),
    ...others.filter((c) => !blockedWithoutEnd(c.base)).flatMap((category) => blockCategory({ category, blocked: true })),
    ...sessionCategory,
    ...(records.length > 0 ? [{ type: 'ADD_CATEGORY_APPS' as const, categoryId: sessionCategoryId, packageNames: records }] : []),
    ...setUrlFilter({ state, childId: child.id, filter: urlFilter }),
    ...deviceIds.map((id) => ping(id, 'ping', settingsStamp))
  ]
  const snapshot: SettingsSnapshot = {
    settingsStamp,
    childId: child.id,
    sessionCategoryId,
    deviceIds,
    categories: others.map((c) => ({
      id: c.id, title: c.base.title, alreadyBlocked: blockedWithoutEnd(c.base), base: { tempBlocked: c.base.tempBlocked, tempBlockTime: c.base.tempBlockTime }
    })),
    urlFilter: { before: child.urlFilter ?? null, applied: urlFilter },
    apps: records.map((app) => ({ app, previousCategoryId: categories.find((c) => c.apps.includes(app))?.id ?? null }))
  }
  return { actions, snapshot }
}

/** Gives back only what is still as these settings left it; `notes` name everything a parent changed since. */
export function planSettingsRestore ({ state, snapshot }: { state: FamilyState, snapshot: SettingsSnapshot }): { actions: SettingsAction[], notes: string[] } {
  const child = state.users.data.find((u) => u.id === snapshot.childId)
  if (!child) throw new ParentConsoleError(`the child ${snapshot.childId} of settings ${snapshot.settingsStamp} is no longer in the family`)
  const categories = new Map(childCategories(state, child.id).map((c) => [c.id, c]))
  const notes: string[] = []
  const actions: SettingsAction[] = []

  for (const item of snapshot.categories.filter((c) => !c.alreadyBlocked)) {
    const current = categories.get(item.id)
    if (!current) notes.push(`category "${item.title}" was removed`)
    else if (!blockedWithoutEnd(current.base)) notes.push(`category "${item.title}" was unblocked or blocked until a time by a parent — left as is`)
    else actions.push(...restoreTemporaryBlocks([item]))
  }

  const sessionApps = categories.get(snapshot.sessionCategoryId)?.apps ?? []
  const removed: string[] = []
  const movedBack = new Map<string, string[]>()
  for (const { app, previousCategoryId } of snapshot.apps.filter((a) => a.previousCategoryId !== snapshot.sessionCategoryId)) {
    if (!sessionApps.includes(app)) {
      notes.push(`${app} is no longer in "${SESSION_CATEGORY_TITLE}": a parent moved it — left as is`)
    } else if (previousCategoryId !== null && categories.has(previousCategoryId)) {
      movedBack.set(previousCategoryId, [...movedBack.get(previousCategoryId) ?? [], app])
    } else {
      if (previousCategoryId !== null) notes.push(`${app}: its former category was removed, the record is dropped`)
      removed.push(app)
    }
  }
  // the server takes an added app out of the child's other categories itself
  for (const [categoryId, packageNames] of movedBack) actions.push({ type: 'ADD_CATEGORY_APPS', categoryId, packageNames })
  if (removed.length > 0) actions.push({ type: 'REMOVE_CATEGORY_APPS', categoryId: snapshot.sessionCategoryId, packageNames: removed })

  if (sameFilter(child.urlFilter ?? null, snapshot.urlFilter.applied)) {
    actions.push(...setUrlFilter({ state, childId: child.id, filter: snapshot.urlFilter.before ?? NO_FILTER }))
  } else {
    notes.push('the url filter was changed by a parent — left as is')
  }

  actions.push(...snapshot.deviceIds.map((id) => ping(id, 'clear', snapshot.settingsStamp)))
  return { actions, notes }
}

async function readCounter (storage: KeyValueStorage): Promise<StampCounter> {
  const raw = await storage.get(COUNTER_KEY)
  return raw ? JSON.parse(raw) as StampCounter : { counter: 0, last: null, active: null }
}

async function readSnapshot (storage: KeyValueStorage, settingsStamp: string): Promise<SettingsSnapshot> {
  const raw = await storage.get(snapshotKey(requireStamp(settingsStamp)))
  if (!raw) {
    throw new ParentConsoleError(
      `no settings ${settingsStamp} in the CLI state directory`,
      'the number comes from `lock --only` of this console; `lock --off` lifts every temporary block without it'
    )
  }
  return JSON.parse(raw) as SettingsSnapshot
}

/**
 * Sends one batch and returns its settingsStamp. The snapshot is written before sending, so settings that
 * reached the server only in part can still be given back.
 */
export async function applySettings ({ session, storage, state, child, apps, urls, dryRun = false }: {
  session: SyncClient, storage: KeyValueStorage, state: FamilyState, child: User, apps: string[], urls: string[], dryRun?: boolean
}): Promise<{ settingsStamp: string, actions: SettingsAction[], devices: string[] }> {
  const counter = await readCounter(storage)
  if (counter.active !== null) {
    throw new ParentConsoleError(
      `settings ${counter.active} are still applied: a snapshot taken now would record them as the former settings`,
      `give them back first: lock --off --restore ${counter.active}`
    )
  }
  const settingsStamp = String(counter.counter + 1).padStart(6, '0')
  // ponytail: six digits end at 999999 — ping tokens are exactly six characters; switch to letters if it is ever reached
  if (settingsStamp.length > 6) throw new ParentConsoleError('settingsStamp ran past 999999')
  const { actions, snapshot } = planSettingsApply({ state, child, apps, urls, settingsStamp })
  const result = { settingsStamp, actions, devices: snapshot.deviceIds }
  if (dryRun) return result

  await storage.set(snapshotKey(settingsStamp), JSON.stringify(snapshot))
  await storage.set(COUNTER_KEY, JSON.stringify({ ...counter, counter: counter.counter + 1, active: settingsStamp }))
  // The server drops a rejected action and still applies the rest, so a ping goes only after the settings were all accepted.
  const isPing = (a: SettingsAction) => 'appLogic' in a && a.appLogic.type === 'PING' && a.appLogic.event === 'ping'
  try {
    await session.push(actions.filter((a) => !isPing(a)))
  } catch (e) {
    if (!(e instanceof ParentConsoleError)) throw e
    throw new ParentConsoleError(
      `settings ${settingsStamp} were not accepted in full, no ping was sent: ${e.message}`,
      `give back what was applied: lock --off --restore ${settingsStamp}`
    )
  }
  await session.push(actions.filter(isPing))
  await storage.set(COUNTER_KEY, JSON.stringify({ counter: counter.counter + 1, last: settingsStamp, active: settingsStamp }))
  return result
}

/** `superseded`: settings applied later replaced these, so their answer will never come. */
export async function getSettingsApplyStatus ({ session, storage, state, settingsStamp }: {
  session: SyncClient, storage: KeyValueStorage, state: FamilyState, settingsStamp: string
}): Promise<{ applied: boolean, superseded: boolean, devices: SettingsApplyDevice[] }> {
  requireConfirmingServer(state)
  const snapshot = await readSnapshot(storage, settingsStamp)
  const { last } = await readCounter(storage)
  const { applied, devices } = await session.settingsApplyStatus(snapshot.childId, settingsStamp)
  return { applied, superseded: last !== null && Number(settingsStamp) < Number(last), devices }
}

export async function restoreSettings ({ session, storage, state, settingsStamp, dryRun = false }: {
  session: SyncClient, storage: KeyValueStorage, state: FamilyState, settingsStamp: string, dryRun?: boolean
}): Promise<{ settingsStamp: string, actions: SettingsAction[], notes: string[] }> {
  const snapshot = await readSnapshot(storage, settingsStamp)
  const counter = await readCounter(storage)
  if (counter.active !== settingsStamp) {
    throw new ParentConsoleError(
      `settings ${settingsStamp} are not the applied ones`,
      counter.active ? `the applied settings are ${counter.active}` : 'they were given back already; `lock --off` lifts every temporary block'
    )
  }
  const { actions, notes } = planSettingsRestore({ state, snapshot })
  if (!dryRun) {
    await session.push(actions)
    await storage.set(COUNTER_KEY, JSON.stringify({ ...counter, active: null }))
  }
  return { settingsStamp, actions, notes }
}

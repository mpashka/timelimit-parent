import type { AdultRole } from '../shared/adult-role.ts'
import type { ScheduleKind } from '../shared/schedules.ts'
import { type BanSpec, BffError, type Failure, type Loophole } from './format.ts'

// @tag:parent-console

/**
 * What the page asks of its BFF: a view per screen, an intent per button, one event to listen to.
 * The shapes below are what the screens read — deliberately narrower than what `src/bff/views.ts`
 * sends, because the browser knows its own views and nothing about the sync protocol
 * (docs/implementation/web-admin.md, "Контракт BFF ⇄ браузер").
 */

export interface Person {
  id: string
  name: string
  mail: string
  timeZone: string
  disableLimitsUntil: number
  adultRole?: AdultRole // @tag:adult-role
  childMail?: string // @tag:family-join-google
  childMailConfirmByCode?: boolean // @tag:family-join-link
}

export interface Device {
  deviceId: string
  name: string
  model: string
  currentUserId: string
  exFlags: number // @tag:device-flags
  launcher: string // @tag:child-homescreen
  cProtectionLevel: string
}

export interface Rule {
  id: string
  dayMask: number
  maxTime: number
  start: number
  end: number
  session: number
  pause: number
  perDay: boolean
  extraTime: boolean
  e?: number
}

export interface ShadowedLimit { ruleId: string, byCategoryId: string, byTitle: string, byMaxTime: number }

export interface CategoryNow {
  id: string
  title: string
  depth: number
  /** The larger of the server's time and the sum of the category's apps. */
  usedTodayMs: number
  /** App time the Daily Budget did not count — under Override.Unlock. @tag:lift-limits */
  outsideBudgetMs: number
  limitNowMs: number | null
  /** The weekly whole-day limit of today, used time summed over the week's days. */
  week: { usedMs: number, limitMs: number } | null
  remaining: { includingExtraTime: number } | null
  extraTimeMs: number
  limitsDisabledUntil: number | null
  temporarilyBlocked: { until: number | null } | null
  blockedNow: 'temporarily-blocked' | 'ban' | 'legacy-blocked-time' | 'limit-reached' | null
  blockedByParent: string | null
  limitedByParent: { id: string, remainingMs: number } | null
  shadowedLimits: ShadowedLimit[]
  dailyLimits: Rule[]
  parentId: string | null
  /** Every app the category holds, whether or not it was used today. */
  appList: AppFace[]
  row: CategoryRow
}

/** How View.Categories draws a category: the BFF's `CategoryRow` (src/bff/views.ts). */
// @tag:category-tree
export interface CategoryRow {
  closed: { until: number | null } | null
  openUntil: number | null
  remaining: { ms: number, tone: 'ok' | 'low' | 'out', burns: boolean } | null
  dailyShare: number | null
  weeklyShare: number | null
  bonusBudget: boolean
}

// @tag:ban-schedule
export interface ScheduleBar {
  current: { kind: ScheduleKind, end: number } | null
  next: { kind: ScheduleKind, start: number, end: number } | null
}

export interface Ban extends BanSpec {
  categoryIds: string[]
  activeNow: boolean
  /** Only in the bans view: which of the two switches the ban belongs to, if any. */
  kind?: ScheduleKind | null
}

export interface NamedCategory { id: string, title: string }

/** An app as a row draws it; `icon` is a path under the BFF, `null` when neither Google Play nor a tablet gave one. */
// @tag:app-icon
export interface AppFace { packageName: string, title: string, icon: string | null }

export interface AppAllowance { packageName: string, title: string, until: number }

// @tag:app-usage @tag:new-app @tag:device-state @tag:app-rule
export interface DeviceStatus { online: boolean, seen: number | null, app: string | null, todayMs: number | null }
export interface DeviceWithStatus extends Device { status: DeviceStatus }
/** `category` — where the app is counted on a device without a DeviceOverride; `devices` — the longest first, each with the category there. */
export interface AppTime extends AppFace { ms: number, devices: Array<{ deviceId: string, ms: number, category: NamedCategory | null }>, category: NamedCategory | null }

/** A category on one device today: the sum of its apps there; `override` — the app is in it on this device only. */
// @tag:category-time
export interface DeviceCategoryTime { category: NamedCategory | null, ms: number, apps: Array<AppTime & { override: boolean }> }

/** `categories` is null while the server gives no time per app. */
export interface DeviceToday extends DeviceWithStatus { categories: DeviceCategoryTime[] | null }
export interface NewApp extends AppFace { section: string, installedAt: number, deviceId: string, device: string, guess: string | null }
export interface AppRule { days: number, limitMinutes: number, hidden: boolean } // @tag:app-hidden

/** `service` — no icon on the home screen of the child's tablets (the one named in `device`, if any). */
export interface WeekApp extends AppFace { weekMs: number, rule: AppRule | null, service: boolean }

export interface AppsView {
  child: Person
  newApps: NewApp[]
  categories: Array<NamedCategory & { apps: Array<WeekApp & { device: string | null }> }>
  other: WeekApp[]
  hiddenApps: AppFace[] // @tag:app-hidden
  appUsageProblem: string | null
  serviceProblem: string | null
}

export interface AppCardView extends AppFace {
  isNew: boolean
  category: NamedCategory | null
  categories: NamedCategory[]
  devices: Array<{ deviceId: string, name: string, category: NamedCategory | null }>
  rule: AppRule | null
  allowanceUntil: number | null
}

export interface DevicesView {
  devices: DeviceWithStatus[]
  unassigned: DeviceWithStatus[]
  appUsageProblem: string | null
}

export interface NowView {
  child: Person
  categories: CategoryNow[]
  bans: Ban[]
  unassignedApps: unknown[] | null
  devices: DeviceToday[]
  unassigned: Array<{ deviceId: string, name: string }> // @tag:lift-limits
  allowances: AppAllowance[]
  apps: AppTime[] | null
  newApps: NewApp[]
  appRules: Array<AppRule & { packageName: string }>
  /** Unsorted: where new apps land until a parent sorts them. */
  unsortedId: string | null
  /** The child's last seven days for the small bars inside an open row, in the shape of the statistics. */
  week: Pick<StatsView, 'fromDay' | 'toDay' | 'usage'>
  loopholes: Loophole[]
  appUsageProblem: string | null
  activeSchedule: ScheduleKind | null
  sleep: { start: number, end: number } | null
  dayEndsAt: number
  midnight: number
  scheduleBar: ScheduleBar
}

// @tag:child-request
export interface RequestItem extends AppFace {
  id: string
  /** the child asks for the category, `title` is its name and `packageName` is empty */
  wholeCategory: boolean
  device: string
  word: string
  createdAt: number
  expiresAt: number
  status: 'waiting' | 'expired' | 'allowed' | 'denied'
  category: { id: string, title: string, usedTodayMs: number, limitNowMs: number | null, week: { usedMs: number, limitMs: number } | null } | null
  categoryIsFallback: boolean
  reason: string | null
  answer: { kind: 'app' | 'category' | 'deny', until: number, word: string, parentName: string, at: number, repeatAfter: number } | null
}

export interface RequestsView {
  child: Person
  dayEndsAt: number
  waiting: RequestItem[]
  earlier: RequestItem[]
  supported: boolean
}

// @tag:parent-code
export type CodeView = { code: string, validUntil: number } | null

// @tag:schedule-profile
export interface ScheduleWindow extends BanSpec { id: string, name: string }

/** `covers` — the profiles this one is not softer than; `categoryIds` — the categories it closes, its own and the ones following a parent. */
// @tag:schedule-profile
export interface ScheduleProfile { id: string, name: string, windowIds: string[], wholeDay: boolean, covers: string[], categoryIds: string[] }

// @tag:schedule-profile
export interface SchedulesView {
  child: Person
  unsortedId: string | null
  categories: NamedCategory[]
  windows: ScheduleWindow[]
  profiles: ScheduleProfile[]
  defaultProfileId: string
}

/** `inherit` — follows the parent, `profileId` is then the parent's; `custom` — rules no profile describes, `bans` lists them. */
// @tag:schedule-profile
export interface CategoryProfile { kind: 'profile' | 'inherit' | 'custom', profileId: string | null, bans: BanSpec[] }

// @tag:schedule-profile @tag:category-limits
export interface ManagedCategory {
  id: string
  title: string
  parentId: string | null
  depth: number
  hidden: boolean
  dailyLimits: Array<{ days: number, minutes: number }>
  weeklyMinutes: number | null
  profile: CategoryProfile
  apps: AppFace[]
}

// @tag:schedule-profile @tag:category-limits
export interface CategoriesView extends Omit<SchedulesView, 'categories'> {
  unsortedId: string | null
  categories: ManagedCategory[]
}

/** Time per app per device per day for `fromDay..toDay`, each with the category it was counted in on its device. */
// @tag:day-stats
export interface StatsView {
  child: Person
  fromDay: number
  toDay: number
  categories: Array<NamedCategory & { parentId: string | null, depth: number }>
  devices: Array<{ deviceId: string, name: string }>
  apps: AppFace[]
  usage: Array<{ day: number, deviceId: string, packageName: string, categoryId: string | null, ms: number }>
  appUsageProblem: string | null
}

export interface UrlFilter { enabled: boolean, allow: string[], block: string[] }

export interface SitesView {
  urlFilter: UrlFilter
  supported: boolean
}

export interface CategoryView {
  id: string
  title: string
  hidden: boolean // @tag:app-hidden
  rules: Rule[]
  shadowedLimits: ShadowedLimit[]
  apps: AppFace[]
}

export interface FamilyView {
  children: Person[]
  parents: Person[]
  devices: Device[]
  signedInUserId: string
  /** Address of the sync server — what a child's device must be pointed at, not where this page lives. */
  serverUrl: string
  apiLevel: number
  message?: string
  waitingRequests: Record<string, number>
}

export interface AddDeviceToken { token: string, deviceId: string }

export interface MailStatus {
  status: 'with family' | 'without family'
  mail: string
  canCreateFamily: boolean
  invitation?: { inviterName: string, inviterMail: string, role?: AdultRole } | null // @tag:parent-invitation
  ownFamily?: { children: number, devices: number, adults: number } | null // @tag:adult-role
}

// @tag:parent-invitation @tag:adult-role
export interface ParentsView {
  parents: Array<{ id: string, name: string, mail: string, role: AdultRole }>
  signedInUserId: string
  invitations: Array<{ mail: string, createdAt: number, role?: AdultRole, confirmByCode?: boolean, awaitingCode?: boolean }>
  invitationsProblem: string | null
}

/** The «Уведомления» screen: `telegram` is null while the server has no bot. @tag:child-request-notify */
export interface NotifyView {
  telegram: { enabled: boolean, chatId: string, chat: string | null, problem: string | null, bot: string | null } | null
  push: {
    on: boolean
    browsers: Array<{ id: string, browser: string, who: string | null, subscribedAt: number, lastSentAt: number | null, thisBrowser: boolean }>
  }
  /** Family devices with TimeLimit where a parent is chosen; `on` — the parent stays signed in there, so a request shows. */
  android: Array<{ id: string, name: string, who: string, on: boolean }>
}

export interface WebConfig { googleClientId?: string, apiUrl?: string }

let apiUrl = ''
let googleClientId: string | undefined
let mailLogin = true

/** False when the sync server sends no mail: the code-by-mail sign-in and the invitation letter are hidden. */
// @tag:family-join-link
export const mailLoginOf = (): boolean => mailLogin

export const apiBase = (): string => apiUrl
export const googleClientIdOf = (): string | undefined => googleClientId

export async function loadWebConfig (): Promise<WebConfig> {
  let config: WebConfig = {}
  try {
    const response = await fetch('./config.json', { cache: 'no-cache' })
    if (response.ok) config = await response.json() as WebConfig
  } catch {
    config = {}
  }
  apiUrl = (config.apiUrl ?? location.origin + '/api').replace(/\/+$/, '')
  googleClientId = config.googleClientId
  // @tag:family-join-link
  try {
    const response = await fetch(apiUrl + '/capabilities', { cache: 'no-cache' })
    if (response.ok) mailLogin = (await response.json() as { mailLogin: boolean }).mailLogin
  } catch {
    mailLogin = true
  }
  return config
}

async function readFailure (response: Response): Promise<Failure> {
  try {
    const body = await response.json() as { error?: Failure }
    if (body.error?.kind) return body.error
  } catch {
    // an answer that is not the agreed failure shape is itself a defect of the pair, reported as one
  }
  return { kind: 'internal', title: `сервер ответил HTTP ${response.status}`, hint: 'обновите страницу; если повторяется — смотрите журнал службы timelimit-bff', signInAgain: false }
}

async function call<T> (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  let response: Response
  try {
    response = await fetch(apiUrl + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  } catch (ex) {
    throw new BffError({
      kind: 'sync-unreachable',
      title: `${apiUrl} не отвечает (${ex instanceof Error ? ex.message : String(ex)})`,
      signInAgain: false
    })
  }
  if (!response.ok) throw new BffError(await readFailure(response))
  return await response.json() as T
}

export interface ViewAnswer<T> { data: T, staleSince?: number }

export const view = <T>(name: string, childId?: string): Promise<ViewAnswer<T>> =>
  call<ViewAnswer<T>>(`/view/${name}${childId ? `?child=${encodeURIComponent(childId)}` : ''}`)

/** Answers with the fresh view of `body.view`, so a pressed button needs no second request. */
export const intent = <T>(name: string, body: Record<string, unknown>): Promise<{ data?: T, signedOut?: true }> =>
  call<{ data?: T, signedOut?: true }>(`/intent/${name}`, body)

export const signIn = {
  mailCode: (mail: string) => call<{ mailLoginToken: string }>('/signin/mail-code', { mail, locale: 'ru' }),
  byMailCode: (mailLoginToken: string, receivedCode: string) => call<{ mailAuthToken: string }>('/signin/by-mail-code', { mailLoginToken, receivedCode }),
  byGoogle: (idToken: string) => call<{ mailAuthToken: string, givenName?: string }>('/signin/by-google', { idToken, locale: 'ru' }),
  mailStatus: (mailAuthToken: string) => call<MailStatus>('/signin/mail-status', { mailAuthToken }),
  session: (mailAuthToken: string) => call<{ userId: string }>('/signin/session', { mailAuthToken }),
  createFamily: (form: { mailAuthToken: string, password: string, parentName: string, timeZone: string }) =>
    call<{ userId: string }>('/signin/create-family', form),
  acceptInvitation: (form: { mailAuthToken: string, password: string, parentName: string, timeZone: string }) =>
    call<{ userId: string } | { awaitingConfirmation: { code: string } }>('/signin/accept-invitation', form),
  declineInvitation: (mailAuthToken: string) => call<{ ok: true }>('/signin/decline-invitation', { mailAuthToken })
}

// @tag:family-join-google
export const join = {
  preview: (idToken: string) => call<{ familyName: string, childName: string }>('/join/preview', { idToken }),
  confirm: (idToken: string, registerToken: string) => call<{ ok: true, confirmCode?: string }>('/join/confirm', { idToken, registerToken })
}

export const signOut = (): Promise<unknown> => call('/signout', {})

export const createAddDeviceToken = (): Promise<AddDeviceToken> => call<AddDeviceToken>('/device/add-token', {})

/** Web Push of child requests; `publicKey` is null when the BFF has no VAPID keys. */
// @tag:child-request-notify
export const push = {
  key: () => call<{ publicKey: string | null }>('/push/key'),
  subscribe: (subscription: PushSubscriptionJSON) => call<{ ok: true }>('/push/subscribe', subscription),
  unsubscribe: (endpoint: string) => call<{ ok: true }>('/push/subscribe', { endpoint }, 'DELETE')
}

/** One payload-free "changed" per family change; `EventSource` reconnects on its own. */
export function listenChanged (onChanged: () => void): () => void {
  const source = new EventSource(apiUrl + '/events', { withCredentials: true })
  source.addEventListener('changed', () => onChanged())
  return () => source.close()
}

import type { AppUsageItem, LaunchableAppItem, ParentInvitation } from '../core/api.ts'
import { isBanActiveAt } from '../core/bans.ts'
import { appCard, type AppLabels, type AppTime, appTimes, appTitle, deviceCategoryTimes, deviceStatus, effectiveCategory, launchablePackages, newApps, packageOf, STATS_DAYS, USAGE_DAYS, usageDays } from '../core/apps.ts'
import { ParentConsoleError } from '../core/errors.ts'
import { dailyLimitRules, weeklyLimitRules } from '../core/operations.ts'
import { categoryDepthOrder, type ChildOverview, childOverview, findChild, shadowedLimits } from '../core/overview.ts'
import { parentCode } from '../core/parent-code.ts'
import { ALL_DAYS, CATEGORY_HIDDEN, NEW_UI_API_LEVEL, PARENT_SESSION_API_LEVEL, URL_FILTER_API_LEVEL } from '../core/protocol.ts'
import { answerCategoryId, isCategoryRequest, requestedCategoryTitle, requestStatus } from '../core/requests.ts'
import { deriveSchedules, effectiveProfile, profileCovers, type ProfileChoice, readProfiles, type Schedules } from '../core/schedule-profiles.ts'
import { type CategoryView, childCategories, children, type FamilyState, parents } from '../core/state.ts'
import { roleOf } from '../shared/adult-role.ts'
import { banEndsAt, dayEnd, SCHEDULE_KINDS, type ScheduleKind, scheduleKind, scheduleWindow } from '../shared/schedules.ts'
import { localTime, timestampAt } from '../shared/time.ts'
import { describeUserAgent } from './push.ts'
import type { StoredPushSubscription } from './store.ts'

// @tag:parent-console

/**
 * What one screen of the web console draws, computed here instead of in the browser.
 * The shapes deliberately mirror what `overview.ts` already returns — see
 * docs/implementation/web-admin.md, "Контракт BFF ⇄ браузер".
 */
export interface ViewEnvelope<T> {
  data: T
  /** Set when the sync server was unreachable and this is the last state we know. */
  staleSince?: number
}

export interface ViewContext {
  state: FamilyState
  now: number
  childId?: string
  /**
   * Where the family lives, as the person would type it. Not the address the BFF dials: inside the
   * compose project that is `http://api:8080`, and a header saying so would name a host nobody can
   * reach.
   */
  serverUrl: string
  signedInUserId: string
  /** Time per app for the child's last seven days, fetched for the views that show it; `problem` says why it is missing. */
  appUsage?: { items: AppUsageItem[] } | { problem: string }
  /** Which tablet has which app on its home screen, for the list that marks service apps; `problem` says why it is missing. */
  launchable?: { items: LaunchableAppItem[] } | { problem: string }
  /** Names and icons from Google Play and the tablets, for the views that show apps. */
  labels?: AppLabels
  /** Addresses invited into the family and not answered yet; `problem` says why the list is missing. */
  invitations?: { items: ParentInvitation[] } | { problem: string }
  /** What the BFF keeps of a child's Schedule Windows and Schedule Profiles; undefined until a parent changed them. */
  schedulesOf?: (childId: string) => Schedules | undefined
  /** Where the family's child requests go, for the «Уведомления» screen. */
  notify?: NotifyContext
}

/**
 * `telegram` is null while the server has no bot token. `chat` is the group's title as the bot sees
 * it; `problem` says why it is missing. `cookieId` marks the browser that asks.
 */
// @tag:child-request-notify
export interface NotifyContext {
  telegram: { enabled: boolean, chatId: string, chat: string | null, problem: string | null, bot: string | null } | null
  pushOn: boolean
  subscriptions: StoredPushSubscription[]
  cookieId: string
}

// @tag:child-request-notify
export const needsNotify = (name: string): boolean => name === 'notify'

// @tag:parent-invitation
export const needsInvitations = (name: string): boolean => name === 'parents'

/** Views that need `/parent/get-app-usage`; the server answers it separately from the sync status. */
export const USAGE_VIEWS = ['now', 'apps', 'devices', 'stats']
export const needsAppUsage = (name: string): boolean => USAGE_VIEWS.includes(name)

/** How many days of time per app a view needs: the daily statistics go as far back as the server keeps it. */
// @tag:day-stats
export const usageDaysOf = (name: string): number => name === 'stats' ? STATS_DAYS : USAGE_DAYS

// @tag:app-service
export const needsLaunchable = (name: string): boolean => name === 'apps'

/** Views that draw apps by name and icon. */
// @tag:app-icon
export const needsLabels = (name: string): boolean =>
  ['now', 'apps', 'devices', 'requests', 'categories', 'stats'].includes(name) || name.startsWith('app/') || name.startsWith('category/')

/** Every app the console may show for the child — the only packages worth a name and an icon. */
// @tag:app-icon
export function visiblePackages (context: ViewContext, view: string): string[] {
  const categoryOwner = view.startsWith('category/') ? context.state.categories[view.slice('category/'.length)]?.base?.childId : undefined
  const child = findChild(context.state, categoryOwner ?? context.childId)
  const devices = new Set(context.state.devices.data.filter((device) => device.currentUserId === child.id).map((device) => device.deviceId))
  return [...new Set([
    ...(view.startsWith('app/') ? [decodeURIComponent(view.slice('app/'.length))] : []),
    ...childCategories(context.state, child.id).flatMap((category) => category.apps.map(packageOf)),
    ...(child.newApps ?? []).map((app) => app.packageName),
    ...(child.requests ?? []).filter((request) => !isCategoryRequest(request)).map((request) => request.packageName),
    ...(child.appAllowances ?? []).map((item) => item.packageName),
    ...(child.appRules ?? []).map((item) => item.packageName),
    ...(usageItems(context) ?? []).map((item) => item.packageName),
    ...(context.state.deviceStates ?? []).filter((item) => devices.has(item.deviceId) && item.app !== '').map((item) => item.app)
  ])]
}

const NO_LABELS: AppLabels = new Map()
const labelsOf = (context: ViewContext): AppLabels => context.labels ?? NO_LABELS
const iconOf = (context: ViewContext, packageName: string): string | null => labelsOf(context).get(packageName)?.icon ?? null
const withIcon = (context: ViewContext) => <T extends { packageName: string }>(item: T) => ({ ...item, icon: iconOf(context, item.packageName) })
const appFace = (context: ViewContext, packageName: string) =>
  ({ packageName, title: appTitle(context.state, packageName, labelsOf(context)), icon: iconOf(context, packageName) })

const usageItems = (context: ViewContext): AppUsageItem[] | null =>
  context.appUsage !== undefined && 'items' in context.appUsage ? context.appUsage.items : null
const usageProblem = (context: ViewContext): string | null =>
  context.appUsage !== undefined && 'problem' in context.appUsage ? context.appUsage.problem : null

// @tag:app-usage @tag:new-app @tag:device-state
function appsToday (context: ViewContext, childId: string) {
  const usage = usageItems(context)
  const { toDay } = usageDays(context.state, childId, context.now)
  return {
    apps: usage === null ? null : appTimes(context.state, childId, usage, toDay, toDay, labelsOf(context)).map(withIcon(context)),
    newApps: newApps(context.state, childId, labelsOf(context)).map(withIcon(context)),
    appUsageProblem: usageProblem(context)
  }
}

function devicesOf (context: ViewContext, childId: string) {
  const usage = usageItems(context)
  const { toDay } = usageDays(context.state, childId, context.now)
  return context.state.devices.data
    .filter((device) => device.currentUserId === childId)
    .map((device) => ({ ...device, status: deviceStatus(context.state, device.deviceId, context.now, usage, toDay, labelsOf(context)) }))
}

/** View.Devices: each device with its categories today, a category's time being its apps' time on that device. */
// @tag:category-time
const devicesToday = (devices: ReturnType<typeof devicesOf>, apps: Array<AppTime & { icon: string | null }> | null) =>
  devices.map((device) => ({ ...device, categories: apps === null ? null : deviceCategoryTimes(apps, device.deviceId) }))

function requireChild (context: ViewContext): string {
  const child = findChild(context.state, context.childId)
  return child.id
}

/** Which Schedule Window is on now and which comes next: the Schedule Bar of View.Categories. */
// @tag:ban-schedule
export interface ScheduleBar {
  current: { kind: ScheduleKind, end: number } | null
  next: { kind: ScheduleKind, start: number, end: number } | null
}

function scheduleBarOf (overview: ChildOverview, now: number): ScheduleBar {
  const windows = SCHEDULE_KINDS
    .map((kind) => ({ kind, window: scheduleWindow(kind, overview.bans, now, overview.child.timeZone) }))
    .flatMap(({ kind, window }) => window === null ? [] : [{ kind, ...window }])
    .sort((a, b) => a.start - b.start)
  const current = windows.find((window) => window.start <= now) ?? null
  const next = current === null ? windows[0] ?? null : null
  return { current: current && { kind: current.kind, end: current.end }, next }
}

/** Less Daily Budget left than this shows the hourglass yellow. */
const LOW_REMAINING_MS = 15 * 60000

/**
 * A row of View.Categories as drawn: red lock while closed (`until` null — closed for good), green
 * clock while open past its Schedule Window, hourglass with the Daily Budget left, and the share of
 * the Daily and Weekly Budget spent for the two bars.
 */
// @tag:category-tree
export interface CategoryRow {
  closed: { until: number | null } | null
  openUntil: number | null
  /** `burns` — the category stays closed past midnight, so what is left is gone with the day. */
  remaining: { ms: number, tone: 'ok' | 'low' | 'out', burns: boolean } | null
  dailyShare: number | null
  weeklyShare: number | null
  /** Bonus Budget changes something: there is a Daily Budget, or a window extra time gets through closes the category. */
  bonusBudget: boolean
}

const isAlways = (ban: { days: number, start: number, end: number }) => ban.days === ALL_DAYS && ban.start === 0 && ban.end === 1439

// @tag:category-tree
function categoryRows (overview: ChildOverview, now: number, midnight: number): Map<string, CategoryRow> {
  const timeZone = overview.child.timeZone
  const tomorrow = localTime(midnight, timeZone)
  const bans = [...overview.bans, ...overview.legacyBans]
  const bansOf = (id: string) => bans.filter((ban) => ban.categoryIds.includes(id))
  const banEnd = (ban: (typeof bans)[number], at: number) => isAlways(ban) ? null : banEndsAt(ban, at, timeZone)
  const opensAfterMidnight = (id: string): number | null => {
    const overnight = bansOf(id).find((ban) => isBanActiveAt(ban, tomorrow.dayOfWeek, 0))
    return overnight === undefined ? midnight : banEnd(overnight, midnight)
  }
  const rows = new Map<string, CategoryRow>()
  for (const category of overview.categories) {
    const activeBan = bansOf(category.id).find((ban) => ban.activeNow)
    const weekSpent = category.week !== null && category.week.usedMs >= category.week.limitMs
    const closedUntil = (): number | null | undefined => {
      switch (category.blockedNow) {
        case 'temporarily-blocked': return category.temporarilyBlocked?.until ?? null
        case 'ban': case 'legacy-blocked-time': return activeBan === undefined ? null : banEnd(activeBan, now)
        case 'limit-reached': return weekSpent ? timestampAt({ dayOfEpoch: tomorrow.dayOfEpoch + (7 - tomorrow.dayOfWeek) % 7, minuteOfDay: 0 }, timeZone) : opensAfterMidnight(category.id)
        default: return category.blockedByParent === null ? undefined : rows.get(category.blockedByParent)?.closed?.until ?? null
      }
    }
    const until = closedUntil()
    const closed = until === undefined ? null : { until }
    const hardClosed = activeBan?.hard === true || (category.blockedByParent !== null && rows.get(category.blockedByParent)?.bonusBudget === false && rows.get(category.blockedByParent)?.closed != null)
    const left = category.limitedByParent?.remainingMs ?? category.remaining?.includingExtraTime ?? null
    const budget = category.limitNowMs === null ? null : category.limitNowMs + category.extraTimeMs
    const ownLeft = category.remaining?.includingExtraTime ?? null
    rows.set(category.id, {
      closed,
      openUntil: closed === null ? category.limitsDisabledUntil : null,
      remaining: left === null
        ? null
        : { ms: left, tone: left === 0 ? 'out' : left < LOW_REMAINING_MS ? 'low' : 'ok', burns: closed !== null && (closed.until === null || closed.until >= midnight) },
      dailyShare: budget === null ? null : budget === 0 ? 1 : Math.min(1, ownLeft === null ? category.usedTodayMs / budget : 1 - ownLeft / budget),
      weeklyShare: category.week === null ? null : category.week.limitMs === 0 ? 1 : Math.min(1, category.week.usedMs / category.week.limitMs),
      // @tag:ban-schedule
      // a hard Schedule Window — its own or a parent's — takes no Bonus Budget: minutes given there wait unused
      bonusBudget: !hardClosed && (category.limitNowMs !== null || (activeBan !== undefined && !activeBan.hard))
    })
  }
  return rows
}

/**
 * A category's time today, the larger of the server's and its apps': the tablet records an app's time
 * always, a category's only while its rules apply — not under Override.Unlock, and in builds before
 * tim-95 not without a rule. `outsideBudgetMs` — the app time the Daily Budget did not count.
 */
// @tag:category-time @tag:lift-limits
export function categoryTimeToday ({ serverMs, appsMs, dailyBudget }: { serverMs: number, appsMs: number, dailyBudget: boolean }): { usedTodayMs: number, outsideBudgetMs: number } {
  return { usedTodayMs: Math.max(serverMs, appsMs), outsideBudgetMs: dailyBudget ? Math.max(appsMs - serverMs, 0) : 0 }
}

const viewNow = (context: ViewContext) => {
  const childId = requireChild(context)
  const overview = childOverview(context.state, childId, context.now)
  const midnight = timestampAt({ dayOfEpoch: overview.dayOfEpoch + 1, minuteOfDay: 0 }, overview.child.timeZone)
  const rows = categoryRows(overview, context.now, midnight)
  // @tag:app-allowance
  const allowances = (overview.child.appAllowances ?? [])
    .filter((item) => item.until > context.now)
    .map((item) => ({ ...item, ...appFace(context, item.packageName) }))
  const categoryViews = childCategories(context.state, childId)
  const today = appsToday(context, childId)
  const week = usageDays(context.state, childId, context.now)
  const descendants = (id: string): string[] =>
    [id, ...overview.categories.filter((item) => item.parentId === id).flatMap((item) => descendants(item.id))]
  return {
    ...overview,
    categories: overview.categories.map((category) => {
      const own = categoryViews.find((item) => item.id === category.id)
      const ids = new Set(descendants(category.id))
      const appsMs = (today.apps ?? []).flatMap((app) => app.devices).filter((item) => item.category !== null && ids.has(item.category.id)).reduce((sum, item) => sum + item.ms, 0)
      return {
        ...category,
        ...categoryTimeToday({ serverMs: category.usedTodayMs, appsMs, dailyBudget: category.limitNowMs !== null }),
        dailyLimits: own ? dailyLimitRules(own) : [],
        row: rows.get(category.id)!,
        appList: [...new Set(category.apps.map(packageOf))].map((packageName) => appFace(context, packageName))
      }
    }),
    ...dayEnd(overview.bans, context.now, overview.child.timeZone),
    midnight,
    scheduleBar: scheduleBarOf(overview, context.now),
    allowances,
    activeSchedule: overview.bans.filter((ban) => ban.activeNow).map((ban) => scheduleKind(ban)).find((kind) => kind !== null) ?? null,
    ...today,
    appRules: overview.child.appRules ?? [],
    unsortedId: overview.child.categoryForNotAssignedApps || null,
    devices: devicesToday(devicesOf(context, childId), today.apps),
    week: { ...week, usage: usageWithCategories(context, childId, week.fromDay, week.toDay) }, // @tag:day-stats
    unassigned: unassignedDevices(context).map(({ deviceId, name }) => ({ deviceId, name }))
  }
}

// @tag:app-usage
const viewApps = (context: ViewContext) => {
  const childId = requireChild(context)
  const { fromDay, toDay } = usageDays(context.state, childId, context.now)
  const usage = usageItems(context)
  const categories = childCategories(context.state, childId)
  const child = context.state.users.data.find((user) => user.id === childId)!
  const week = usage === null ? [] : appTimes(context.state, childId, usage, fromDay, toDay, labelsOf(context))
  const rules = new Map((child.appRules ?? []).map((rule) => [rule.packageName, rule]))
  const childDevices = context.state.devices.data.filter((device) => device.currentUserId === childId).map((device) => device.deviceId)
  const launchableItems = context.launchable !== undefined && 'items' in context.launchable ? context.launchable.items : []
  const reported = new Set(launchableItems.map((item) => item.deviceId))
  // a tablet that has sent no icon yet would make every app look service; such a tablet decides nothing
  const isService = (packageName: string, deviceIds: string[]) => deviceIds.length > 0 && deviceIds.every((deviceId) => reported.has(deviceId)) &&
    !launchablePackages(launchableItems, deviceIds).has(packageName)
  const silent = context.state.devices.data.filter((device) => childDevices.includes(device.deviceId) && !reported.has(device.deviceId)).map((device) => device.name)
  const row = (packageName: string, service = isService(packageName, childDevices)) => {
    const rule = rules.get(packageName)
    return {
      ...appFace(context, packageName),
      weekMs: week.find((item) => item.packageName === packageName)?.ms ?? 0,
      rule: rule === undefined ? null : { days: rule.days, limitMinutes: rule.limitMinutes, hidden: rule.hidden },
      service
    }
  }
  const deviceNames = new Map(context.state.devices.data.map((device) => [device.deviceId, device.name]))
  const entry = (specifier: string) => {
    const [packageName, deviceId] = specifier.split('@')
    if (deviceId === undefined) return { ...row(packageName), device: null }
    return { ...row(packageName, isService(packageName, [deviceId])), device: deviceNames.get(deviceId) ?? 'удалённый планшет' }
  }
  return {
    child,
    newApps: newApps(context.state, childId, labelsOf(context)).map(withIcon(context)),
    categories: categories.map((category) => ({
      id: category.id,
      title: category.base.title,
      apps: [...new Set([...category.apps.filter((app) => !app.includes(':')), ...week.filter((item) => item.category?.id === category.id).map((item) => item.packageName)])]
        .map(entry)
        .sort((a, b) => b.weekMs - a.weekMs)
    })),
    other: week.filter((item) => item.category === null).map((item) => row(item.packageName)),
    // @tag:app-hidden a hidden package drops out of the tablet's app list, so the rules are the only place it is seen
    hiddenApps: (child.appRules ?? []).filter((rule) => rule.hidden).map((rule) => appFace(context, rule.packageName)),
    appUsageProblem: usageProblem(context),
    serviceProblem: context.launchable !== undefined && 'problem' in context.launchable
      ? context.launchable.problem
      : silent.length > 0 ? `${silent.join(', ')} ещё не прислали значки — обновите TimeLimit на этих планшетах` : null
  }
}

const viewApp = (packageName: string, context: ViewContext) => {
  const childId = requireChild(context)
  return {
    ...appCard(context.state, childId, packageName, context.now, labelsOf(context)),
    icon: iconOf(context, packageName)
  }
}

// @tag:lift-limits
/** A tablet nobody is chosen on limits nothing, which is how a parent lifts the limits off one tablet. */
const unassignedDevices = (context: ViewContext) => {
  const users = new Set(context.state.users.data.map((user) => user.id))
  return context.state.devices.data.filter((device) => !users.has(device.currentUserId))
}

// @tag:device-state
const viewDevices = (context: ViewContext) => {
  const childId = requireChild(context)
  const { toDay } = usageDays(context.state, childId, context.now)
  return {
    devices: devicesOf(context, childId),
    unassigned: unassignedDevices(context)
      .map((device) => ({ ...device, status: deviceStatus(context.state, device.deviceId, context.now, null, toDay, labelsOf(context)) })),
    appUsageProblem: usageProblem(context)
  }
}

// @tag:child-request
const viewRequests = (context: ViewContext) => {
  const childId = requireChild(context)
  const overview = childOverview(context.state, childId, context.now)
  const timeZone = overview.child.timeZone
  const today = localTime(context.now, timeZone).dayOfEpoch
  const names = new Map(context.state.users.data.map((user) => [user.id, user.name]))
  const deviceNames = new Map(context.state.devices.data.map((device) => [device.deviceId, device.name]))
  const activeSchedule = overview.bans.find((ban) => ban.activeNow)
  const describe = (request: NonNullable<typeof overview.child.requests>[number]) => {
    const categoryId = answerCategoryId(context.state, request, childId)
    const category = overview.categories.find((item) => item.id === categoryId) ?? null
    const reason = isCategoryRequest(request) && category === null ? 'категорию уже удалили' : request.categoryId === '' || category === null
      ? 'новое приложение — ещё нет категории'
      : category.blockedNow === 'limit-reached' ? `лимит «${category.title}» на сегодня кончился`
        : category.blockedNow === 'temporarily-blocked' ? `родитель закрыл «${category.title}»`
          : category.blockedNow === 'ban' || category.blockedNow === 'legacy-blocked-time'
            ? (activeSchedule && scheduleKind(activeSchedule) === 'sleep' ? 'сейчас Сон' : activeSchedule && scheduleKind(activeSchedule) === 'study' ? 'сейчас Учёба' : 'сейчас запрет')
            : null
    return {
      id: request.id,
      ...(isCategoryRequest(request)
        ? { packageName: '', title: requestedCategoryTitle(context.state, request), icon: null }
        : appFace(context, request.packageName)),
      wholeCategory: isCategoryRequest(request),
      device: deviceNames.get(request.deviceId) ?? 'удалённый планшет',
      word: request.word,
      createdAt: request.createdAt,
      expiresAt: request.expiresAt,
      status: requestStatus(request, context.now),
      category: category === null ? null : { id: category.id, title: category.title, usedTodayMs: category.usedTodayMs, limitNowMs: category.limitNowMs, week: category.week },
      categoryIsFallback: request.categoryId === '' && category !== null,
      reason,
      answer: request.answer === undefined ? null : { ...request.answer, parentName: names.get(request.answer.parentUserId) ?? 'родитель' }
    }
  }
  const all = (overview.child.requests ?? []).map(describe)
  return {
    child: overview.child,
    ...dayEnd(overview.bans, context.now, timeZone),
    waiting: all.filter((item) => item.status === 'waiting'),
    earlier: all.filter((item) => item.status !== 'waiting' && localTime(item.createdAt, timeZone).dayOfEpoch === today),
    supported: context.state.apiLevel >= NEW_UI_API_LEVEL
  }
}

// @tag:parent-code
const viewCode = (context: ViewContext) => {
  const secret = context.state.users.parentCodeSecret
  return secret ? parentCode(secret, context.now) : null
}

const viewSites = (context: ViewContext) => {
  const childId = requireChild(context)
  const child = context.state.users.data.find((user) => user.id === childId)
  return {
    child,
    urlFilter: child?.urlFilter ?? { enabled: false, allow: [], block: [] },
    supported: context.state.apiLevel >= URL_FILTER_API_LEVEL
  }
}

const viewFamily = (context: ViewContext) => ({
  children: children(context.state),
  parents: parents(context.state),
  devices: context.state.devices.data,
  signedInUserId: context.signedInUserId,
  serverUrl: context.serverUrl,
  apiLevel: context.state.apiLevel,
  parentSessionsSupported: context.state.apiLevel >= PARENT_SESSION_API_LEVEL,
  // @tag:child-request
  waitingRequests: Object.fromEntries(children(context.state).map((child) => [
    child.id, (child.requests ?? []).filter((request) => requestStatus(request, context.now) === 'waiting').length
  ])),
  message: context.state.message
})

// @tag:parent-invitation
const viewParents = (context: ViewContext) => ({
  parents: parents(context.state).map((adult) => ({ id: adult.id, name: adult.name, mail: adult.mail, role: roleOf(adult) })),
  signedInUserId: context.signedInUserId,
  invitations: context.invitations && 'items' in context.invitations ? context.invitations.items : [],
  invitationsProblem: context.invitations && 'problem' in context.invitations ? context.invitations.problem : null
})

/**
 * Schedule Windows and Schedule Profiles as Manage shows them, read off the rules — opening a screen
 * writes nothing. `covers` lists the profiles each one is not softer than; `categoryIds` — the
 * categories it closes, its own and the ones following a parent.
 */
// @tag:schedule-profile
function schedulesFace (context: ViewContext, childId: string, categories: CategoryView[]) {
  const schedules = context.schedulesOf?.(childId) ?? deriveSchedules(categories)
  const choices = readProfiles(categories, schedules)
  const effective = new Map(categories.map((category) => [category.id, effectiveProfile(categories, choices, category.id)]))
  return {
    choices,
    effective,
    face: {
      windows: schedules.windows,
      profiles: schedules.profiles.map((profile) => ({
        ...profile,
        covers: schedules.profiles.filter((other) => profileCovers(schedules, profile, other)).map((other) => other.id),
        categoryIds: categories.filter((category) => effective.get(category.id) === profile.id).map((category) => category.id)
      })),
      defaultProfileId: schedules.defaultProfileId
    }
  }
}

const profileOf = (choice: ProfileChoice | undefined, effective: string | null) => choice?.kind === 'custom'
  ? { kind: 'custom' as const, profileId: null, bans: choice.bans.map(({ days, start, end, hard }) => ({ days, start, end, hard })) }
  : { kind: choice?.kind ?? 'inherit', profileId: effective, bans: [] }

// @tag:schedule-profile @tag:category-limits
const viewCategories = (context: ViewContext) => {
  const childId = requireChild(context)
  const categories = childCategories(context.state, childId)
  const child = context.state.users.data.find((user) => user.id === childId)!
  const { choices, effective, face } = schedulesFace(context, childId, categories)
  const ids = new Set(categories.map((category) => category.id))
  return {
    child,
    unsortedId: child.categoryForNotAssignedApps || null,
    categories: categoryDepthOrder(categories).map(({ category, depth }) => ({
      id: category.id,
      title: category.base.title,
      parentId: ids.has(category.base.parentCategoryId) ? category.base.parentCategoryId : null,
      depth,
      hidden: (category.base.flags & CATEGORY_HIDDEN) !== 0, // @tag:app-hidden
      dailyLimits: dailyLimitRules(category).map((rule) => ({ days: rule.dayMask, minutes: Math.round(rule.maxTime / 60000) })),
      weeklyMinutes: weeklyLimitRules(category).map((rule) => Math.round(rule.maxTime / 60000))[0] ?? null,
      profile: profileOf(choices.get(category.id), effective.get(category.id) ?? null),
      apps: [...new Set(category.apps)].map((packageName) => appFace(context, packageName))
    })),
    ...face
  }
}

// @tag:schedule-profile
const viewSchedules = (context: ViewContext) => {
  const childId = requireChild(context)
  const categories = childCategories(context.state, childId)
  const child = context.state.users.data.find((user) => user.id === childId)!
  return {
    child,
    unsortedId: child.categoryForNotAssignedApps || null,
    categories: categoryDepthOrder(categories).map(({ category }) => ({ id: category.id, title: category.base.title })),
    ...schedulesFace(context, childId, categories).face
  }
}

/** Time per app, device and day of `fromDay..toDay`, each with the category it was counted in on its device. */
// @tag:day-stats @tag:category-time
function usageWithCategories (context: ViewContext, childId: string, fromDay: number, toDay: number) {
  const categoryIdOf = new Map<string, string | null>()
  const categoryOn = (packageName: string, deviceId: string): string | null => {
    const key = `${packageName}@${deviceId}`
    if (!categoryIdOf.has(key)) categoryIdOf.set(key, effectiveCategory(context.state, childId, packageName, deviceId)?.id ?? null)
    return categoryIdOf.get(key)!
  }
  return (usageItems(context) ?? [])
    .filter((item) => item.day >= fromDay && item.day <= toDay && item.ms > 0)
    .map((item) => ({ ...item, categoryId: categoryOn(item.packageName, item.deviceId) }))
}

/**
 * Statistics by day: time per app per device per day for as long as the server keeps it, each item
 * with the category it was counted in on its device. The screen picks and sums on its own, so a
 * change of what or how long is shown needs no request.
 */
// @tag:day-stats @tag:category-time
const viewStats = (context: ViewContext) => {
  const childId = requireChild(context)
  const { fromDay, toDay } = usageDays(context.state, childId, context.now, STATS_DAYS)
  const categories = childCategories(context.state, childId)
  const ids = new Set(categories.map((category) => category.id))
  const usage = usageWithCategories(context, childId, fromDay, toDay)
  const names = new Map(context.state.devices.data.map((device) => [device.deviceId, device.name]))
  const deviceIds = [...new Set([
    ...context.state.devices.data.filter((device) => device.currentUserId === childId).map((device) => device.deviceId),
    ...usage.map((item) => item.deviceId)
  ])]
  return {
    child: context.state.users.data.find((user) => user.id === childId)!,
    fromDay,
    toDay,
    categories: categoryDepthOrder(categories).map(({ category, depth }) => ({
      id: category.id,
      title: category.base.title,
      parentId: ids.has(category.base.parentCategoryId) ? category.base.parentCategoryId : null,
      depth
    })),
    devices: deviceIds.map((deviceId) => ({ deviceId, name: names.get(deviceId) ?? 'удалённое устройство' })),
    apps: [...new Set(usage.map((item) => item.packageName))].map((packageName) => appFace(context, packageName)),
    usage,
    appUsageProblem: usageProblem(context)
  }
}

// @tag:child-request-notify
function viewNotify (context: ViewContext) {
  const notify = context.notify
  if (!notify) throw new ParentConsoleError('the notify view was built without its settings')
  const adults = parents(context.state)
  return {
    telegram: notify.telegram,
    push: {
      on: notify.pushOn,
      browsers: notify.subscriptions.map((subscription) => ({
        id: subscription.id,
        browser: describeUserAgent(subscription.userAgent),
        who: adults.find((adult) => adult.id === subscription.userId)?.name ?? null,
        subscribedAt: subscription.createdAt,
        lastSentAt: subscription.lastSentAt,
        thisBrowser: subscription.cookieId === notify.cookieId
      }))
    },
    android: parentDevices(context.state)
  }
}

/**
 * Family devices with TimeLimit where a parent is chosen: the app shows a child request there
 * (`ParentRequestNotification`) only while the parent stays signed in (`isUserKeptSignedIn`).
 * `cAppVersion` 0 is a parent session or the CLI, not an app.
 */
// @tag:child-request-notify
const parentDevices = (state: FamilyState) => {
  const adults = parents(state)
  return state.devices.data.flatMap((device) => {
    const adult = adults.find((user) => user.id === device.currentUserId)
    return adult && device.cAppVersion > 0 ? [{ id: device.deviceId, name: device.name, who: adult.name, on: device.isUserKeptSignedIn }] : []
  })
}

const views: Record<string, (context: ViewContext) => unknown> = {
  now: viewNow,
  stats: viewStats,
  categories: viewCategories,
  schedules: viewSchedules,
  sites: viewSites,
  requests: viewRequests,
  apps: viewApps,
  devices: viewDevices,
  code: viewCode,
  family: viewFamily,
  parents: viewParents,
  notify: viewNotify
}

export function buildView (name: string, context: ViewContext): unknown {
  if (name.startsWith('category/')) return viewCategory(name.slice('category/'.length), context)
  if (name.startsWith('app/')) return viewApp(decodeURIComponent(name.slice('app/'.length)), context)
  const build = views[name]
  if (!build) {
    throw new ParentConsoleError(`no such view: ${name}`, `known views: ${Object.keys(views).join(', ')}, category/<id>`)
  }
  return build(context)
}

/** «подробнее» on a category row: its rules read-only and its apps; its time is in View. */
function viewCategory (categoryId: string, context: ViewContext) {
  const category = context.state.categories[categoryId]
  if (!category) throw new ParentConsoleError(`no category with id ${categoryId}`)
  const childId = category.base?.childId
  return {
    id: category.id,
    title: category.base?.title ?? category.id,
    hidden: ((category.base?.flags ?? 0) & CATEGORY_HIDDEN) !== 0, // @tag:app-hidden
    parentId: category.base?.parentCategoryId || null,
    rules: category.rules,
    shadowedLimits: childId ? shadowedLimits(childCategories(context.state, childId), category.id) : [],
    apps: category.apps.map((packageName) => appFace(context, packageName))
  }
}

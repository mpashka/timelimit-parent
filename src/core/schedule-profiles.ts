import { banKey, banRule, banSegments, type BanSpec, isBanRule, readBans, type Segment } from './bans.ts'
import { ParentConsoleError } from './errors.ts'
import { categoryDepthOrder } from './overview.ts'
import { ALL_DAYS, MINUTE_MAX, type ParentAction } from './protocol.ts'
import type { CategoryView } from './state.ts'
import { scheduleKind, WINDOW_NAMES } from '../shared/schedules.ts'
import { formatClock } from '../shared/time.ts'

// @tag:schedule-profile

/** A Schedule Window as the BFF keeps it: Window Name, days and hours; `end` is the last closed minute, as in a ban. */
export interface ScheduleWindow extends BanSpec {
  id: string
  name: string
}

/** A Schedule Profile: the windows a category of it is closed in, or the whole day. */
export interface ScheduleProfile {
  id: string
  name: string
  windowIds: string[]
  wholeDay: boolean
}

/**
 * What the BFF keeps for one child. The rules on the sync server stay the truth about what is closed;
 * `categoryProfiles` only tells apart profiles that close the same windows.
 */
export interface Schedules {
  windows: ScheduleWindow[]
  profiles: ScheduleProfile[]
  defaultProfileId: string
  categoryProfiles: Array<{ categoryId: string, profileId: string }>
}

/** Which profile a category follows: its own, its parent's, or rules no profile describes — kept as they are. */
export type ProfileChoice =
  | { kind: 'profile', profileId: string }
  | { kind: 'inherit' }
  | { kind: 'custom', bans: BanSpec[] }

/** What a category is closed in: banKeys of the windows, or the whole day. */
interface Closed { keys: Set<string>, wholeDay: boolean }

const OPEN: Closed = { keys: new Set(), wholeDay: false }
const WHOLE_DAY_SEGMENT: Segment = { days: ALL_DAYS, start: 0, end: MINUTE_MAX }

// `tlp ban add --to 23:59` stores 23:58 as the last closed minute, and the family's «Закрыто» was made so
const isWholeDay = (ban: BanSpec): boolean => ban.hard && ban.days === ALL_DAYS && ban.start === 0 && ban.end >= MINUTE_MAX - 1

const union = (a: Closed, b: Closed): Closed => ({ keys: new Set([...a.keys, ...b.keys]), wholeDay: a.wholeDay || b.wholeDay })
const covers = (a: Closed, b: Closed): boolean => a.wholeDay || (!b.wholeDay && [...b.keys].every((key) => a.keys.has(key)))
const sameClosed = (a: Closed, b: Closed): boolean => covers(a, b) && covers(b, a)

const ownBans = (category: CategoryView): BanSpec[] => readBans([category]).filter((ban) => !ban.legacy)

function closedOfBans (bans: BanSpec[]): Closed {
  return { keys: new Set(bans.filter((ban) => !isWholeDay(ban)).map(banKey)), wholeDay: bans.some(isWholeDay) }
}

function closedOfProfile (schedules: Schedules, profile: ScheduleProfile): Closed {
  const windows = schedules.windows.filter((window) => profile.windowIds.includes(window.id))
  return { keys: new Set(windows.map(banKey)), wholeDay: profile.wholeDay }
}

export function findProfile (schedules: Schedules, profileId: string): ScheduleProfile {
  const profile = schedules.profiles.find((item) => item.id === profileId)
  if (!profile) throw new ParentConsoleError(`no Schedule Profile ${profileId}`, `profiles: ${schedules.profiles.map((item) => item.name).join(', ')}`)
  return profile
}

/** `stricter` closes at least everything `softer` closes — the order «подкатегория не мягче родителя» is about. */
export const profileCovers = (schedules: Schedules, stricter: ScheduleProfile, softer: ScheduleProfile): boolean =>
  covers(closedOfProfile(schedules, stricter), closedOfProfile(schedules, softer))

/**
 * Schedules of a child no parent has set up yet, read off the rules: every closed time that is not
 * the whole day becomes a window, and the four profiles of the board are built from the windows
 * recognised as Сон and Учёба. Ids follow from the shape, so two reads of the same rules agree.
 */
export function deriveSchedules (categories: CategoryView[]): Schedules {
  const bans = readBans(categories).filter((ban) => !ban.legacy && !isWholeDay(ban))
    .sort((a, b) => b.categoryIds.length - a.categoryIds.length)
  const named = new Set<string>()
  const windows = bans.map((ban): ScheduleWindow => {
    const kind = scheduleKind(ban)
    const name = kind !== null && !named.has(kind) ? WINDOW_NAMES[kind] : `${formatClock(ban.start)}–${formatClock((ban.end + 1) % 1440)}`
    if (kind !== null) named.add(kind)
    return { id: `w${ban.days}-${ban.start}-${ban.end}-${ban.hard ? 'h' : 's'}`, name, days: ban.days, start: ban.start, end: ban.end, hard: ban.hard }
  })
  const of = (name: string) => windows.filter((window) => window.name === name).map((window) => window.id)
  return {
    windows,
    profiles: [
      { id: 'always', name: 'Всегда', windowIds: [], wholeDay: false },
      { id: 'night', name: 'Не ночью', windowIds: of(WINDOW_NAMES.sleep), wholeDay: false },
      { id: 'leisure', name: 'Досуг', windowIds: [...of(WINDOW_NAMES.sleep), ...of(WINDOW_NAMES.study)], wholeDay: false },
      { id: 'closed', name: 'Закрыто', windowIds: [], wholeDay: true }
    ],
    defaultProfileId: 'closed',
    categoryProfiles: []
  }
}

/**
 * The profile of every category, read off its rules top-down: a subcategory that closes nothing
 * beyond its parent follows the parent; otherwise the profile that closes exactly what the
 * category is closed in, and when none does — its own rules, shown and left alone.
 */
export function readProfiles (categories: CategoryView[], schedules: Schedules): Map<string, ProfileChoice> {
  const choices = new Map<string, ProfileChoice>()
  const closed = new Map<string, Closed>()
  for (const { category } of categoryDepthOrder(categories)) {
    const parentClosed = closed.get(category.base.parentCategoryId)
    const bans = ownBans(category)
    const own = closedOfBans(bans)
    const total = union(parentClosed ?? OPEN, own)
    closed.set(category.id, total)
    if (parentClosed !== undefined && covers(parentClosed, own)) {
      choices.set(category.id, { kind: 'inherit' })
      continue
    }
    const matching = schedules.profiles.filter((profile) => sameClosed(closedOfProfile(schedules, profile), total))
    const remembered = schedules.categoryProfiles.find((item) => item.categoryId === category.id)?.profileId
    const profile = matching.find((item) => item.id === remembered) ?? matching[0]
    choices.set(category.id, profile ? { kind: 'profile', profileId: profile.id } : { kind: 'custom', bans })
  }
  return choices
}

/**
 * Rules that make the server match `choices`: a window goes on the topmost category that needs it,
 * a subcategory carries only what its parent does not close already. A category is left alone while
 * neither its closed time nor its parent's changes, so stray duplicates of a window are not touched
 * by an unrelated change; a custom category is never touched. Daily and Weekly Budget rules are not
 * windows and are not looked at.
 */
export function profileActions ({ categories, schedules, choices }: {
  categories: CategoryView[], schedules: Schedules, choices: Map<string, ProfileChoice>
}): ParentAction[] {
  const wanted = new Map<string, Closed>()
  const actual = new Map<string, Closed>()
  const actions: ParentAction[] = []
  for (const { category } of categoryDepthOrder(categories)) {
    const parentId = category.base.parentCategoryId
    const parentWanted = wanted.get(parentId) ?? OPEN
    const own = closedOfBans(ownBans(category))
    actual.set(category.id, union(actual.get(parentId) ?? OPEN, own))
    const choice = choices.get(category.id) ?? { kind: 'inherit' }
    if (choice.kind === 'custom') {
      wanted.set(category.id, union(parentWanted, own))
      continue
    }
    const profile = choice.kind === 'profile' ? findProfile(schedules, choice.profileId) : null
    const total = profile === null ? parentWanted : union(parentWanted, closedOfProfile(schedules, profile))
    wanted.set(category.id, total)
    const parentChanged = !sameClosed(parentWanted, actual.get(parentId) ?? OPEN)
    if (!parentChanged && sameClosed(total, actual.get(category.id)!)) continue
    actions.push(...ownRuleActions(category, profile === null ? [] : ownSegments(schedules, profile, parentWanted)))
  }
  return actions
}

/** Rules of a new root category with `profileId` — it has no rules yet to compare with. */
export const newCategoryRules = (schedules: Schedules, profileId: string, categoryId: string): ParentAction[] =>
  ownSegments(schedules, findProfile(schedules, profileId), OPEN).map(({ segment, hard }) => banRule({ categoryId, segment, hard }))

/** The segments a category of `profile` carries itself, beyond what its parent closes. */
function ownSegments (schedules: Schedules, profile: ScheduleProfile, parentClosed: Closed): Array<{ segment: Segment, hard: boolean }> {
  if (parentClosed.wholeDay) return []
  if (profile.wholeDay) return [{ segment: WHOLE_DAY_SEGMENT, hard: true }]
  return schedules.windows
    .filter((window) => profile.windowIds.includes(window.id) && !parentClosed.keys.has(banKey(window)))
    .flatMap((window) => banSegments(window).map((segment) => ({ segment, hard: window.hard })))
}

function ownRuleActions (category: CategoryView, segments: Array<{ segment: Segment, hard: boolean }>): ParentAction[] {
  const spare = category.rules.filter(isBanRule)
  const missing = segments.filter(({ segment, hard }) => {
    const index = spare.findIndex((rule) => rule.dayMask === segment.days && rule.start === segment.start && rule.end === segment.end && rule.extraTime === hard)
    if (index < 0) return true
    spare.splice(index, 1)
    return false
  })
  return [
    ...spare.map((rule): ParentAction => ({ type: 'DELETE_TIMELIMIT_RULE', ruleId: rule.id })),
    ...missing.map(({ segment, hard }) => banRule({ categoryId: category.id, segment, hard }))
  ]
}

/** What the BFF stores after a change: the schedules, and which profile each category chose. */
export const rememberProfiles = (schedules: Schedules, choices: Map<string, ProfileChoice>): Schedules => ({
  ...schedules,
  categoryProfiles: [...choices].flatMap(([categoryId, choice]) => choice.kind === 'profile' ? [{ categoryId, profileId: choice.profileId }] : [])
})

/** The profile a category is closed by, its own or its nearest ancestor's; null for custom rules. */
export function effectiveProfile (categories: CategoryView[], choices: Map<string, ProfileChoice>, categoryId: string): string | null {
  for (let id = categoryId; ;) {
    const choice = choices.get(id)
    if (choice === undefined || choice.kind === 'custom') return null
    if (choice.kind === 'profile') return choice.profileId
    const parent = categories.find((category) => category.id === id)?.base.parentCategoryId
    if (parent === undefined) return null
    id = parent
  }
}

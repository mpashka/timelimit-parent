import { deviceSpecifier } from '../core/apps.ts'
import type { BanSpec } from '../core/bans.ts'
import { ParentConsoleError } from '../core/errors.ts'
import { generateId } from '../core/ids.ts'
import {
  addChild, allowCategoryUntil, allowChildUntil, blockCategory, grantExtraTime, lockChild,
  moveApp, renameAdult, renameCategory, renameDevice, revokeExtraTime, setDailyLimit, setUrlFilter, setWeeklyLimit, unlockChild
} from '../core/operations.ts'
import { findCategory, findChild, findDevice } from '../core/overview.ts'
import { answerRequest, setAppAllowance } from '../core/requests.ts'
import { ALL_DAYS, CATEGORY_HIDDEN, type ParentAction, type UrlFilter } from '../core/protocol.ts'
import {
  deriveSchedules, effectiveProfile, findProfile, newCategoryRules, profileActions, profileCovers, type ProfileChoice,
  readProfiles, rememberProfiles, type Schedules, type ScheduleWindow
} from '../core/schedule-profiles.ts'
import { type CategoryView, childCategories, type FamilyState, parents } from '../core/state.ts'
import { findDeviceFlag } from '../shared/device-flags.ts'
import { labelProblem } from '../shared/label.ts'

// @tag:parent-console

/**
 * What the parent meant by pressing one button, turned into protocol actions here so the browser
 * never learns the protocol — docs/implementation/web-admin.md, "Контракт BFF ⇄ браузер".
 */
export interface IntentContext {
  state: FamilyState
  now: number
  /** What the BFF keeps of a child's Schedule Windows and Schedule Profiles; undefined until a parent changed them. */
  schedulesOf?: (childId: string) => Schedules | undefined
}

/** The actions to push and, for a change of Schedule Windows or Profiles, what the BFF keeps once they are pushed. */
export interface IntentResult {
  actions: ParentAction[]
  schedules?: { childId: string, schedules: Schedules }
}

type Body = Record<string, unknown>

/** The request body crosses a trust boundary, so every field is checked before it reaches `core`. */
function str (body: Body, field: string): string {
  const value = body[field]
  if (typeof value !== 'string' || value === '') throw badRequest(`${field} must be a non-empty string`)
  return value
}

function optionalStr (body: Body, field: string): string | undefined {
  const value = body[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw badRequest(`${field} must be a string`)
  return value
}

function num (body: Body, field: string): number {
  const value = body[field]
  if (typeof value !== 'number' || !Number.isFinite(value)) throw badRequest(`${field} must be a number`)
  return value
}

function optionalNum (body: Body, field: string): number | undefined {
  const value = body[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw badRequest(`${field} must be a number`)
  return value
}

function bool (body: Body, field: string): boolean {
  const value = body[field]
  if (typeof value !== 'boolean') throw badRequest(`${field} must be true or false`)
  return value
}

function strings (body: Body, field: string): string[] {
  const value = body[field]
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw badRequest(`${field} must be an array of strings`)
  }
  return value as string[]
}

export class BadRequestError extends ParentConsoleError {
  constructor (message: string, hint = 'the browser and the BFF disagree about the request — reload the page') {
    super(message, hint)
    this.name = 'BadRequestError'
  }
}

const badRequest = (message: string): BadRequestError => new BadRequestError(message)

const child = (context: IntentContext, body: Body) => findChild(context.state, optionalStr(body, 'child'))

const category = (context: IntentContext, body: Body, childId: string) =>
  findCategory(childCategories(context.state, childId), str(body, 'category'))

function banSpec (body: Body): BanSpec {
  const spec = { days: num(body, 'days'), start: num(body, 'start'), end: num(body, 'end'), hard: bool(body, 'hard') }
  if (spec.days < 0 || spec.days > ALL_DAYS) throw badRequest('days must be a weekday mask')
  if (spec.start < 0 || spec.start > 1439 || spec.end < 0 || spec.end > 1439) throw badRequest('start and end are minutes of the day')
  return spec
}

// @tag:schedule-profile
function scheduleScope (context: IntentContext, body: Body) {
  const childId = child(context, body).id
  const categories = childCategories(context.state, childId)
  const schedules = context.schedulesOf?.(childId) ?? deriveSchedules(categories)
  return { childId, categories, schedules, choices: readProfiles(categories, schedules) }
}

// @tag:schedule-profile
function scheduleChange ({ childId, categories, schedules, choices, first = [] }: {
  childId: string, categories: CategoryView[], schedules: Schedules, choices: Map<string, ProfileChoice>, first?: ParentAction[]
}): IntentResult {
  return {
    actions: [...first, ...profileActions({ categories, schedules, choices })],
    schedules: { childId, schedules: rememberProfiles(schedules, choices) }
  }
}

// @tag:schedule-profile
function scheduleWindowOf (body: Body, id: string): ScheduleWindow {
  const name = str(body, 'name')
  const problem = labelProblem(name)
  if (problem !== null) throw new BadRequestError(`bad Window Name: ${problem}`, problem)
  const spec = banSpec(body)
  if (spec.days === 0) throw new BadRequestError('the window has no days', 'Отметьте хотя бы один день.')
  if (spec.start === (spec.end + 1) % 1440) throw new BadRequestError('the window has no hours', 'Начало и конец совпадают — выберите разные часы.')
  return { id, name: name.trim(), ...spec }
}

const descendantsOf = (categories: CategoryView[], id: string): string[] =>
  categories.filter((c) => c.base.parentCategoryId === id).flatMap((c) => [c.id, ...descendantsOf(categories, c.id)])

const intents: Record<string, (context: IntentContext, body: Body) => ParentAction[] | IntentResult> = {
  grant: (context, body) => {
    const childId = child(context, body).id
    const minutes = num(body, 'minutes')
    const target = category(context, body, childId)
    const args = { state: context.state, category: target, minutes: Math.abs(minutes), now: context.now }
    return minutes >= 0 ? grantExtraTime(args) : revokeExtraTime(args)
  },

  allow: (context, body) => {
    const target = child(context, body)
    const until = num(body, 'until')
    const categoryQuery = optionalStr(body, 'category')
    if (!categoryQuery) return allowChildUntil(target, until)
    return allowCategoryUntil({ state: context.state, category: category(context, body, target.id), until, now: context.now })
  },

  lock: (context, body) => {
    const target = child(context, body)
    if (optionalStr(body, 'category')) {
      return blockCategory({ category: category(context, body, target.id), blocked: body.off !== true, until: optionalNum(body, 'until') })
    }
    return body.off === true
      ? unlockChild({ state: context.state, child: target })
      : lockChild({ state: context.state, child: target, until: optionalNum(body, 'until') })
  },

  // @tag:schedule-profile
  // null — «как у родителя»: the subcategory follows whatever its parent is closed in
  'category-profile': (context, body) => {
    const scope = scheduleScope(context, body)
    const target = findCategory(scope.categories, str(body, 'category'))
    const profileId = optionalStr(body, 'profile')
    const parent = scope.categories.find((c) => c.id === target.base.parentCategoryId)
    if (profileId === undefined) {
      if (!parent) throw new BadRequestError(`«${target.base.title}» is a root category: it has no parent to follow`, 'Выберите профиль.')
      scope.choices.set(target.id, { kind: 'inherit' })
      return scheduleChange(scope)
    }
    const profile = findProfile(scope.schedules, profileId)
    const parentProfileId = parent ? effectiveProfile(scope.categories, scope.choices, parent.id) : null
    if (parentProfileId !== null) {
      const parentProfile = findProfile(scope.schedules, parentProfileId)
      if (!profileCovers(scope.schedules, profile, parentProfile)) {
        throw new ParentConsoleError(`«${profile.name}» мягче «${parentProfile.name}» у «${parent!.base.title}»`,
          `Подкатегория не мягче родителя: выберите «${parentProfile.name}» или строже.`)
      }
      if (profileCovers(scope.schedules, parentProfile, profile)) {
        scope.choices.set(target.id, { kind: 'inherit' })
        return scheduleChange(scope)
      }
    }
    scope.choices.set(target.id, { kind: 'profile', profileId })
    return scheduleChange(scope)
  },

  // @tag:schedule-profile
  // without `window` — a new Schedule Window, in no profile yet
  'schedule-window': (context, body) => {
    const scope = scheduleScope(context, body)
    const id = optionalStr(body, 'window')
    if (id !== undefined && !scope.schedules.windows.some((window) => window.id === id)) throw badRequest(`no Schedule Window ${id}`)
    const window = scheduleWindowOf(body, id ?? generateId())
    const windows = id === undefined ? [...scope.schedules.windows, window] : scope.schedules.windows.map((item) => item.id === id ? window : item)
    return scheduleChange({ ...scope, schedules: { ...scope.schedules, windows } })
  },

  // @tag:schedule-profile
  'schedule-window-remove': (context, body) => {
    const scope = scheduleScope(context, body)
    const id = str(body, 'window')
    if (!scope.schedules.windows.some((window) => window.id === id)) throw badRequest(`no Schedule Window ${id}`)
    return scheduleChange({
      ...scope,
      schedules: {
        ...scope.schedules,
        windows: scope.schedules.windows.filter((window) => window.id !== id),
        profiles: scope.schedules.profiles.map((profile) => ({ ...profile, windowIds: profile.windowIds.filter((item) => item !== id) }))
      }
    })
  },

  // @tag:schedule-profile
  'schedule-profile': (context, body) => {
    const scope = scheduleScope(context, body)
    const profile = findProfile(scope.schedules, str(body, 'profile'))
    const windowIds = strings(body, 'windows')
    const unknown = windowIds.find((id) => !scope.schedules.windows.some((window) => window.id === id))
    if (unknown !== undefined) throw badRequest(`no Schedule Window ${unknown}`)
    const changed = { ...profile, windowIds, wholeDay: bool(body, 'wholeDay') }
    return scheduleChange({ ...scope, schedules: { ...scope.schedules, profiles: scope.schedules.profiles.map((item) => item.id === profile.id ? changed : item) } })
  },

  // @tag:schedule-profile
  'schedule-default': (context, body) => {
    const scope = scheduleScope(context, body)
    const profile = findProfile(scope.schedules, str(body, 'profile'))
    return { actions: [], schedules: { childId: scope.childId, schedules: rememberProfiles({ ...scope.schedules, defaultProfileId: profile.id }, scope.choices) } }
  },

  // @tag:schedule-profile @tag:category-limits
  // a new root category gets the default Schedule Profile at once, a new subcategory follows its parent
  'category-add': (context, body) => {
    const scope = scheduleScope(context, body)
    const title = str(body, 'title')
    const problem = labelProblem(title)
    if (problem !== null) throw new BadRequestError(`bad category title: ${problem}`, problem)
    const parentQuery = optionalStr(body, 'parent')
    const parent = parentQuery ? findCategory(scope.categories, parentQuery) : null
    const categoryId = generateId()
    return {
      actions: [
        { type: 'CREATE_CATEGORY', childId: scope.childId, categoryId, title: title.trim() },
        ...(parent ? [{ type: 'SET_PARENT_CATEGORY', categoryId, parentCategory: parent.id } as const] : newCategoryRules(scope.schedules, scope.schedules.defaultProfileId, categoryId))
      ],
      schedules: { childId: scope.childId, schedules: rememberProfiles(scope.schedules, scope.choices) }
    }
  },

  // @tag:category-limits
  // apps of a subcategory go to its parent; of a root one — to Unsorted, where the tablet puts any app without a category
  'category-remove': (context, body) => {
    const target = category(context, body, child(context, body).id)
    const categories = childCategories(context.state, target.base.childId)
    const subcategories = categories.filter((c) => c.base.parentCategoryId === target.id)
    if (subcategories.length > 0) {
      throw new ParentConsoleError(`«${target.base.title}» has subcategories`, `Сначала перенесите или удалите ${subcategories.map((c) => `«${c.base.title}»`).join(', ')}.`)
    }
    const unsorted = context.state.users.data.find((user) => user.id === target.base.childId)?.categoryForNotAssignedApps
    if (target.id === unsorted) throw new ParentConsoleError(`«${target.base.title}» holds new apps`, 'Категорию, куда попадают новые приложения, удалить нельзя.')
    const parent = categories.find((c) => c.id === target.base.parentCategoryId)
    return [
      ...(parent && target.apps.length > 0 ? [{ type: 'ADD_CATEGORY_APPS', categoryId: parent.id, packageNames: target.apps } as const] : []),
      { type: 'DELETE_CATEGORY', categoryId: target.id }
    ]
  },

  // @tag:schedule-profile @tag:category-limits
  // '' moves to the root; a category that followed its old parent keeps the profile it was closed by
  'category-move': (context, body) => {
    const scope = scheduleScope(context, body)
    const target = findCategory(scope.categories, str(body, 'category'))
    const parentQuery = body.parent === '' ? '' : str(body, 'parent')
    const parentId = parentQuery === '' ? '' : findCategory(scope.categories, parentQuery).id
    if (parentId === target.id || descendantsOf(scope.categories, target.id).includes(parentId)) {
      throw new ParentConsoleError(`«${target.base.title}» cannot go inside itself`, 'Выберите категорию вне её поддерева.')
    }
    const followed = effectiveProfile(scope.categories, scope.choices, target.id)
    if (scope.choices.get(target.id)?.kind === 'inherit' && followed !== null) scope.choices.set(target.id, { kind: 'profile', profileId: followed })
    return scheduleChange({
      ...scope,
      categories: scope.categories.map((c) => c.id === target.id ? { ...c, base: { ...c.base, parentCategoryId: parentId } } : c),
      first: [{ type: 'SET_PARENT_CATEGORY', categoryId: target.id, parentCategory: parentId }]
    })
  },

  // @tag:category-limits
  'weekly-limit-set': (context, body) => {
    const childId = child(context, body).id
    const minutes = body.minutes === null ? null : num(body, 'minutes')
    return setWeeklyLimit({ category: category(context, body, childId), minutes })
  },

  'limit-set': (context, body) => {
    const childId = child(context, body).id
    const minutes = body.minutes === null ? null : num(body, 'minutes')
    return setDailyLimit({ category: category(context, body, childId), minutes, days: optionalNum(body, 'days') ?? ALL_DAYS })
  },

  'app-move': (context, body) => {
    const childId = child(context, body).id
    const target = optionalStr(body, 'category')
    const device = optionalStr(body, 'device')
    const packageName = str(body, 'package')
    return moveApp({
      state: context.state,
      childId,
      packageName: device ? deviceSpecifier(packageName, findDevice(context.state, device).deviceId) : packageName,
      target: target ? category(context, body, childId) : null
    })
  },

  'filter-set': (context, body) => {
    const filter = body.filter
    if (typeof filter !== 'object' || filter === null) throw badRequest('filter must be an object')
    const value = filter as Body
    const parsed: UrlFilter = { enabled: bool(value, 'enabled'), allow: strings(value, 'allow'), block: strings(value, 'block') }
    return setUrlFilter({ state: context.state, childId: child(context, body).id, filter: parsed })
  },

  // @tag:child-request
  'request-answer': (context, body) => {
    const answer = str(body, 'answer')
    if (answer !== 'app' && answer !== 'category' && answer !== 'deny') throw badRequest('answer must be app, category or deny')
    return answerRequest({
      state: context.state,
      requestId: str(body, 'request'),
      answer,
      until: answer === 'deny' ? 0 : num(body, 'until'),
      word: optionalStr(body, 'word') ?? ''
    })
  },

  // @tag:app-allowance
  'app-allow': (context, body) => setAppAllowance({ childId: child(context, body).id, packageName: str(body, 'package'), until: num(body, 'until') }),

  // @tag:category-limits
  'category-rename': (context, body) => {
    const childId = child(context, body).id
    const title = body.title
    if (typeof title !== 'string') throw badRequest('title must be a string')
    return renameCategory({ category: category(context, body, childId), title })
  },

  // @tag:app-rule @tag:app-hidden
  // The action sets the whole rule, so a field the body leaves out keeps its current value.
  'app-rule': (context, body) => {
    const target = child(context, body)
    const packageName = str(body, 'package')
    const current = target.appRules?.find((rule) => rule.packageName === packageName)
    const days = optionalNum(body, 'days') ?? current?.days ?? ALL_DAYS
    const limitMinutes = optionalNum(body, 'limitMinutes') ?? current?.limitMinutes ?? -1
    const hidden = body.hidden === undefined ? current?.hidden ?? false : bool(body, 'hidden')
    if (!Number.isInteger(days) || days < 0 || days > ALL_DAYS) throw badRequest('days must be a weekday mask')
    if (!Number.isInteger(limitMinutes) || limitMinutes < -1 || limitMinutes > 1440) throw badRequest('limitMinutes must be -1..1440')
    return [{ type: 'SET_APP_RULE', userId: target.id, packageName, days, limitMinutes, hidden }]
  },

  // @tag:child-homescreen
  'device-launcher': (context, body) => {
    const packageName = body.package
    if (typeof packageName !== 'string' || packageName.length > 256) throw badRequest('package must be a string up to 256 chars')
    return [{ type: 'UPDATE_DEVICE_LAUNCHER', deviceId: findDevice(context.state, str(body, 'device')).deviceId, packageName: packageName.trim() }]
  },

  // @tag:app-hidden
  'category-hide': (context, body) => {
    const { id } = category(context, body, child(context, body).id)
    return [{ type: 'UPDATE_CATEGORY_FLAGS', categoryId: id, modified: CATEGORY_HIDDEN, values: bool(body, 'hidden') ? CATEGORY_HIDDEN : 0 }]
  },

  // @tag:device-flags
  'device-flag': (context, body) => {
    const flag = findDeviceFlag(str(body, 'flag'))
    if (!flag) throw badRequest('flag must be one of the device flags')
    const { deviceId } = findDevice(context.state, str(body, 'device'))
    return [{ type: 'UPDATE_DEVICE_EXPERIMENTAL_FLAGS', deviceId, mask: flag.bit, value: bool(body, 'on') ? flag.bit : 0 }]
  },

  // @tag:parent-console
  'device-rename': (context, body) => {
    const name = body.name
    if (typeof name !== 'string') throw badRequest('name must be a string')
    return renameDevice({ device: findDevice(context.state, str(body, 'device')), name })
  },

  // @tag:lift-limits
  'device-assign': (context, body) => {
    const device = findDevice(context.state, str(body, 'device'))
    const assigned = bool(body, 'assigned')
    const returnsTo = context.state.users.data.find((user) => user.id === device.defUser && user.type === 'child')
    if (!assigned && returnsTo && device.defUserTimeout > 0) {
      throw new BadRequestError(`${device.name} сам вернётся к ${returnsTo.name} при включении экрана`,
        'На планшете включён автоматический выход к пользователю по умолчанию — выключите его в настройках TimeLimit на планшете, потом снимайте ограничения.')
    }
    return [{ type: 'SET_DEVICE_USER', deviceId: device.deviceId, userId: assigned ? child(context, body).id : '' }]
  },

  // @tag:adult-role
  'adult-rename': (context, body) => {
    const name = body.name
    if (typeof name !== 'string') throw badRequest('name must be a string')
    const userId = str(body, 'user')
    const adult = parents(context.state).find((user) => user.id === userId)
    if (!adult) throw new ParentConsoleError(`no adult ${userId} in the family`, 'reload the screen')
    return renameAdult({ adult, name })
  },

  'child-add': (context, body) => addChild({ name: str(body, 'name'), timeZone: str(body, 'timeZone') }).actions
}

/**
 * Building an intent is pure: it reads the body and the state and returns actions. So anything it
 * throws means the browser asked for something this state cannot serve — a missing category, a
 * ban index from a screen that has moved on — and the cure is always the same, reload the screen.
 * Classifying that as an internal failure would send the person to the logs for their own stale tab.
 */
export function buildIntent (name: string, context: IntentContext, body: Body): IntentResult {
  const build = intents[name]
  if (!build) {
    throw new BadRequestError(`no such intent: ${name}`, `known intents: ${Object.keys(intents).join(', ')}`)
  }
  try {
    const result = build(context, body)
    return Array.isArray(result) ? { actions: result } : result
  } catch (error) {
    if (error instanceof BadRequestError) throw error
    if (error instanceof ParentConsoleError) throw new BadRequestError(error.message, error.hint)
    throw error
  }
}

export const intentNames = (): string[] => Object.keys(intents)

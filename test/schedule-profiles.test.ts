// @tag:schedule-profile
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildIntent } from '../src/bff/intents.ts'
import { buildView } from '../src/bff/views.ts'
import { type ParentAction, type ServerRule } from '../src/core/protocol.ts'
import type { Schedules } from '../src/core/schedule-profiles.ts'
import type { CategoryView, FamilyState } from '../src/core/state.ts'
import { fixtureState } from './helpers.ts'

type Rule = [mask: number, start: number, end: number, hard: boolean]

const ALL = 127
const WEEKDAYS = 31
const SLEEP: Rule[] = [[ALL, 1290, 1439, true], [ALL, 0, 359, true]]
const STUDY: Rule = [WEEKDAYS, 450, 899, false]
const DAILY_3H: ServerRule = { id: 'limit', extraTime: false, dayMask: ALL, maxTime: 3 * 3600000, start: 0, end: 1439, session: 0, pause: 0, perDay: true }

function category (id: string, rules: Rule[], parent = '', limits: ServerRule[] = []): CategoryView {
  return {
    id,
    apps: [`app.${id}`],
    rules: [...rules.map(([dayMask, start, end, hard], i): ServerRule => ({
      id: `${id}${i}`, extraTime: hard, dayMask, maxTime: 0, start, end, session: 0, pause: 0, perDay: false
    })), ...limits.map((rule) => ({ ...rule, id: `${id}-${rule.id}` }))],
    usedTimes: [],
    versions: { base: '', apps: '', rules: '', usedTime: '', tasks: '' },
    base: {
      categoryId: id, childId: 'child1', title: id, blockedTimes: '', extraTime: 0, extraTimeDay: -1, tempBlocked: false, tempBlockTime: 0,
      version: '', parentCategoryId: parent, blockAllNotifications: false, timeWarnings: 0, mblCharging: 0, mblMobile: 0, sort: 0, dlu: 0, flags: 0,
      blockNotificationDelay: 0, networks: [], atw: []
    }
  }
}

// The family's rules on 2026-12-06: Games repeats the windows of Readers, Restricted was closed for
// the day by `tlp ban add --to 23:59` and kept its Сон, Unsorted has only a Daily Budget.
const familyCategories = (): CategoryView[] => [
  category('Readers', [...SLEEP, STUDY], '', [DAILY_3H]),
  category('Games', [...SLEEP, STUDY], 'Readers'),
  category('Education', SLEEP),
  category('Tools', SLEEP),
  category('Music', [], 'Tools'),
  category('Communication', []),
  category('Chats', SLEEP, 'Communication'),
  category('System', []),
  category('Restricted', [[ALL, 0, 1438, true], ...SLEEP]),
  category('Settings', [], 'Restricted'),
  category('Unsorted', [], '', [{ ...DAILY_3H, maxTime: 60000 }])
]

function familyState (categories = familyCategories()): FamilyState {
  const state = fixtureState()
  state.categories = Object.fromEntries(categories.map((item) => [item.id, item]))
  state.users.data.find((user) => user.id === 'child1')!.categoryForNotAssignedApps = 'Unsorted'
  return state
}

interface CategoriesView {
  categories: Array<{ id: string, profile: { kind: string, profileId: string | null, bans: unknown[] } }>
  windows: Array<{ id: string, name: string }>
  profiles: Array<{ id: string, name: string, covers: string[] }>
}

const view = (state: FamilyState, schedules?: Schedules): CategoriesView =>
  buildView('categories', { state, now: 0, childId: 'child1', serverUrl: '', signedInUserId: 'parnt1', schedulesOf: () => schedules }) as CategoriesView

function profiles (state: FamilyState, schedules?: Schedules): Record<string, string> {
  const shown = view(state, schedules)
  const names = new Map(shown.profiles.map((profile) => [profile.id, profile.name]))
  return Object.fromEntries(shown.categories.map(({ id, profile }) =>
    [id, profile.kind === 'custom' ? 'свой набор' : `${profile.kind === 'inherit' ? 'от родителя ' : ''}${names.get(profile.profileId!)}`]))
}

const intent = (state: FamilyState, name: string, body: Record<string, unknown>, schedules?: Schedules) =>
  buildIntent(name, { state, now: 0, schedulesOf: () => schedules }, { child: 'child1', ...body })

/** Applies created and deleted rules to a copy of the state, as the sync server would. */
function applied (state: FamilyState, actions: ParentAction[]): FamilyState {
  const next = structuredClone(state)
  for (const action of actions) {
    if (action.type === 'DELETE_TIMELIMIT_RULE') {
      for (const item of Object.values(next.categories)) item.rules = item.rules.filter((rule) => rule.id !== action.ruleId)
    }
    if (action.type === 'CREATE_TIMELIMIT_RULE') {
      const { rule } = action
      next.categories[rule.categoryId].rules.push({
        id: rule.ruleId, extraTime: rule.extraTime, dayMask: rule.days, maxTime: rule.time, start: rule.start ?? 0, end: rule.end ?? 1439, session: rule.dur ?? 0, pause: rule.pause ?? 0, perDay: rule.perDay ?? false
      })
    }
  }
  return next
}

const ruleShapes = (state: FamilyState, id: string) =>
  state.categories[id].rules.filter((rule) => rule.maxTime === 0).map((rule) => `${rule.dayMask} ${rule.start}-${rule.end}${rule.extraTime ? '' : ' soft'}`).sort()

test('the family as it is: every category gets its profile from the rules, with nothing to send', () => {
  const state = familyState()
  assert.deepEqual(profiles(state), {
    Readers: 'Досуг',
    Games: 'от родителя Досуг',
    Education: 'Не ночью',
    Tools: 'Не ночью',
    Music: 'от родителя Не ночью',
    Communication: 'Всегда',
    Chats: 'Не ночью',
    System: 'Всегда',
    Restricted: 'Закрыто',
    Settings: 'от родителя Закрыто',
    Unsorted: 'Всегда'
  })
  assert.deepEqual(view(state).windows.map((window) => window.name), ['Сон', 'Учёба'])
  assert.deepEqual(intent(state, 'schedule-default', { profile: 'closed' }).actions, [], 'storing the schedules for the first time sends nothing')
})

test('a profile goes on the topmost category that needs it, and Daily Budget rules stay', () => {
  const state = familyState()
  const result = intent(state, 'category-profile', { category: 'Communication', profile: 'night' })
  const after = applied(state, result.actions)
  assert.deepEqual(ruleShapes(after, 'Communication'), ['127 0-359', '127 1290-1439'])
  assert.deepEqual(ruleShapes(after, 'Chats'), [], 'Chats follows Communication now, its own Сон would be a duplicate')
  assert.equal(after.categories.Readers.rules.length, state.categories.Readers.rules.length)
  assert.equal(profiles(after, result.schedules!.schedules).Chats, 'от родителя Не ночью')

  const closed = applied(state, intent(state, 'category-profile', { category: 'Tools', profile: 'closed' }).actions)
  assert.deepEqual(ruleShapes(closed, 'Tools'), ['127 0-1439'])
})

test('a changed Schedule Window moves its rules everywhere it closes, and duplicates on a subcategory go', () => {
  const state = familyState()
  const result = intent(state, 'schedule-window', { window: 'w127-1290-359-h', name: 'Сон', days: ALL, start: 1320, end: 359, hard: true })
  const after = applied(state, result.actions)
  for (const id of ['Readers', 'Education', 'Tools', 'Chats']) assert.ok(ruleShapes(after, id).includes('127 1320-1439'), id)
  assert.deepEqual(ruleShapes(after, 'Games'), [])
  assert.deepEqual(ruleShapes(after, 'Restricted'), ruleShapes(state, 'Restricted'), 'closed for the whole day anyway — left as it was')
  assert.deepEqual(profiles(after, result.schedules!.schedules), profiles(state))
})

test('a subcategory cannot be softer than its parent; choosing the parent\'s profile means following it', () => {
  const state = familyState()
  assert.throws(() => intent(state, 'category-profile', { category: 'Games', profile: 'night' }), /мягче/)
  const stricter = intent(state, 'category-profile', { category: 'Games', profile: 'closed' })
  assert.deepEqual(ruleShapes(applied(state, stricter.actions), 'Games'), ['127 0-1439'])
  assert.deepEqual(intent(state, 'category-profile', { category: 'Games', profile: 'leisure' }).actions, [], 'Games already follows Readers')
  assert.deepEqual(view(state).profiles.find((profile) => profile.id === 'night')!.covers, ['always', 'night'])
})

test('rules no profile describes are a custom set: shown with their bans and left alone by other changes', () => {
  const state = familyState([...familyCategories(), category('Odd', [[WEEKDAYS, 600, 659, true]])])
  const odd = view(state).categories.find((item) => item.id === 'Odd')!
  assert.equal(odd.profile.kind, 'custom')
  assert.deepEqual(odd.profile.bans, [{ days: WEEKDAYS, start: 600, end: 659, hard: true }])
  const changed = intent(state, 'schedule-window', { window: 'w127-1290-359-h', name: 'Сон', days: ALL, start: 1320, end: 359, hard: true })
  assert.ok(!changed.actions.some((action) => action.type === 'DELETE_TIMELIMIT_RULE' && action.ruleId === 'Odd0'))
  const chosen = applied(state, intent(state, 'category-profile', { category: 'Odd', profile: 'always' }).actions)
  assert.deepEqual(ruleShapes(chosen, 'Odd'), [])
})

test('moving a following subcategory to the root keeps what closed it; a new root category gets the default profile', () => {
  const state = familyState()
  const moved = intent(state, 'category-move', { category: 'Music', parent: '' })
  assert.deepEqual(moved.actions[0], { type: 'SET_PARENT_CATEGORY', categoryId: 'Music', parentCategory: '' })
  assert.deepEqual(ruleShapes(applied(state, moved.actions), 'Music'), ['127 0-359', '127 1290-1439'])

  const added = intent(state, 'category-add', { title: 'Новая' }).actions
  assert.equal(added[0].type, 'CREATE_CATEGORY')
  assert.deepEqual(added.slice(1).map((action) => action.type === 'CREATE_TIMELIMIT_RULE' && [action.rule.days, action.rule.start, action.rule.end, action.rule.extraTime]), [[ALL, 0, 1439, true]])
})

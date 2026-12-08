// @tag:category-tree @tag:ban-schedule @tag:lift-limits
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildView, type CategoryRow, type ScheduleBar } from '../src/bff/views.ts'
import type { FamilyState } from '../src/core/state.ts'
import { usageDays } from '../src/core/apps.ts'
import { fixtureState, moscow } from './helpers.ts'

const MINUTE = 60000

interface CategoriesView { scheduleBar: ScheduleBar, midnight: number, categories: Array<{ id: string, row: CategoryRow }> }

function viewAt (state: FamilyState, now: number): CategoriesView {
  return buildView('now', { state, now, childId: 'child1', serverUrl: '', signedInUserId: 'parnt1' }) as CategoriesView
}

const rowOf = (view: CategoriesView, id: string): CategoryRow => view.categories.find((category) => category.id === id)!.row

test('Monday 18:20: the Schedule Bar says open now and Sleep next, Games shows what is left of its Daily Budget', () => {
  const view = viewAt(fixtureState(), moscow(14, 18, 20))
  assert.deepEqual(view.scheduleBar, { current: null, next: { kind: 'sleep', start: moscow(14, 21), end: moscow(15, 7) } })
  assert.equal(view.midnight, moscow(15, 0))
  const games = rowOf(view, 'games1')
  assert.deepEqual({ ...games, dailyShare: Math.round(games.dailyShare! * 1000) / 1000 }, {
    closed: null,
    openUntil: null,
    remaining: { ms: 25 * MINUTE, tone: 'ok', burns: false },
    dailyShare: 0.643,
    weeklyShare: null,
    bonusBudget: true
  })
  assert.deepEqual(rowOf(view, 'allow1'), { closed: null, openUntil: null, remaining: null, dailyShare: null, weeklyShare: null, bonusBudget: false })
})

test('during Sleep the bar names it, and the time left of a closed category burns with the day', () => {
  const view = viewAt(fixtureState(), moscow(14, 21, 40))
  assert.deepEqual(view.scheduleBar, { current: { kind: 'sleep', end: moscow(15, 7) }, next: null })
  assert.deepEqual(rowOf(view, 'games1').closed, { until: moscow(15, 7) })
  assert.deepEqual(rowOf(view, 'games1').remaining, { ms: 25 * MINUTE, tone: 'ok', burns: true })
  assert.equal(rowOf(view, 'yt0001').closed?.until, moscow(15, 7), 'a subcategory is closed as long as its parent')
})

test('a spent Daily Budget closes the category until Sleep lets go next morning', () => {
  const state = fixtureState()
  state.categories.games1.base!.extraTime = 0
  state.categories.games1.usedTimes = [{ day: 20710, time: 60 * MINUTE, start: 0, end: 1439 }]
  const games = rowOf(viewAt(state, moscow(14, 18, 20)), 'games1')
  assert.deepEqual(games.closed, { until: moscow(15, 7) })
  assert.deepEqual(games.remaining, { ms: 0, tone: 'out', burns: true })
  assert.equal(games.dailyShare, 1)
})

test('extra time left after the Daily Budget is spent shows yellow and fills the bar to what is used of both', () => {
  const state = fixtureState()
  state.categories.games1.usedTimes = [{ day: 20710, time: 60 * MINUTE, start: 0, end: 1439 }]
  const games = rowOf(viewAt(state, moscow(14, 18, 20)), 'games1')
  assert.deepEqual(games.remaining, { ms: 10 * MINUTE, tone: 'low', burns: false })
  assert.equal(Math.round(games.dailyShare! * 70), 60)
})

test('Override.Lock till midnight closes the category and its subcategory', () => {
  const state = fixtureState()

  Object.assign(state.categories.games1.base!, { tempBlocked: true, tempBlockTime: moscow(15, 0) })
  const view = viewAt(state, moscow(14, 18, 20))
  assert.deepEqual(rowOf(view, 'games1').closed, { until: moscow(15, 0) })
  assert.deepEqual(rowOf(view, 'yt0001').closed, { until: moscow(15, 0) })
})

test('limits lifted for the child show as open until then, not closed', () => {
  const state = fixtureState()
  state.users.data.find((user) => user.id === 'child1')!.disableLimitsUntil = moscow(14, 22)
  const games = rowOf(viewAt(state, moscow(14, 21, 40)), 'games1')
  assert.equal(games.closed, null)
  assert.equal(games.openUntil, moscow(14, 22))
})

test('the thin bar is the share of the Weekly Budget spent since Monday', () => {
  const state = fixtureState()
  state.categories.games1.rules.push({ id: 'rulW01', extraTime: false, dayMask: 127, maxTime: 5 * 60 * MINUTE, start: 0, end: 1439, session: 0, pause: 0, perDay: false })
  assert.equal(rowOf(viewAt(state, moscow(14, 18, 20)), 'games1').weeklyShare, 0.15)
})

test('Override.Unlock of a category: open past Sleep, the Daily Budget bar by the server time, the app time beyond it marked', () => {
  const state = fixtureState()
  state.categories.games1.base!.dlu = moscow(14, 22)
  const now = moscow(14, 21, 40)
  const { toDay } = usageDays(state, 'child1', now)
  const appUsage = { items: [{ deviceId: 'devC01', day: toDay, packageName: 'com.game', ms: 80 * MINUTE }, { deviceId: 'devC01', day: toDay, packageName: 'com.android.dialer', ms: 3 * MINUTE }] }
  const view = buildView('now', { state, now, childId: 'child1', serverUrl: '', signedInUserId: 'parnt1', appUsage }) as {
    categories: Array<{ id: string, row: CategoryRow, usedTodayMs: number, outsideBudgetMs: number }>
  }
  const games = view.categories.find((category) => category.id === 'games1')!
  assert.deepEqual({ closed: games.row.closed, openUntil: games.row.openUntil, remaining: games.row.remaining }, { closed: null, openUntil: moscow(14, 22), remaining: null })
  assert.equal(Math.round(games.row.dailyShare! * 1000) / 1000, 0.643, '45 of 60 + 10 Bonus Budget minutes, as the server counted them')
  assert.deepEqual([games.usedTodayMs, games.outsideBudgetMs], [80 * MINUTE, 35 * MINUTE])
  const allowed = view.categories.find((category) => category.id === 'allow1')!
  assert.deepEqual([allowed.usedTodayMs, allowed.outsideBudgetMs], [3 * MINUTE, 0], 'without a Daily Budget there is nothing to be outside of')
})

test('a hard Schedule Window takes no Bonus Budget — not on the category, not on its subcategory', () => {
  const view = viewAt(fixtureState(), moscow(14, 22, 30))
  const rows = view.categories.filter((category) => category.row.closed !== null).map((category) => [category.id, category.row.bonusBudget])
  assert.ok(rows.length > 0, 'something is closed by Sleep at 22:30')
  for (const [id, bonus] of rows) assert.equal(bonus, false, `${String(id)} closed by a hard window offers Bonus Budget`)
})

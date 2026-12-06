import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseDays } from '../src/shared/time.ts'
import { banEndsAt, banLabel, BffError, closedByBan, errorText, type FailureKind, formatCountdown, formatDuration, formatUntil, liftStep, shortUntil } from '../src/web/format.ts'
import { moscow } from './helpers.ts'

test('durations read as minutes, hours and hours with padded minutes', () => {
  assert.deepEqual([0, 59999, 45 * 60000, 3600000, 65 * 60000, -5].map(formatDuration), ['0 мин', '0 мин', '45 мин', '1 ч', '1 ч 05 мин', '0 мин'])
})

test('ban labels show the end as the first free minute and days as ranges', () => {
  assert.equal(banLabel({ days: 127, start: 1260, end: 419, hard: true }), '21:00–07:00, пн–вс')
  assert.equal(banLabel({ days: parseDays('mo-fr'), start: 480, end: 839, hard: true }), '08:00–14:00, пн–пт')
  assert.equal(banLabel({ days: parseDays('mo,we,sa,su'), start: 1320, end: 1439, hard: false }), '22:00–24:00, пн, ср, сб, вс')
  assert.equal(banLabel({ days: parseDays('mo-th,sa'), start: 0, end: 59, hard: true }), '00:00–01:00, пн–чт, сб')
})

test('an overnight ban seen in the evening ends tomorrow morning, seen in the morning ends today', () => {
  const ban = { days: 127, start: 1260, end: 419, hard: true }
  assert.equal(banEndsAt(ban, moscow(14, 22), 'Europe/Moscow'), moscow(15, 7))
  assert.equal(banEndsAt(ban, moscow(14, 6), 'Europe/Moscow'), moscow(14, 7))
  assert.equal(formatUntil(moscow(15, 7), moscow(14, 22), 'Europe/Moscow'), 'до завтра 07:00')
  assert.equal(formatUntil(moscow(14, 23, 30), moscow(14, 22), 'Europe/Moscow'), 'до 23:30')
  assert.equal(formatUntil(moscow(17, 9), moscow(14, 22), 'Europe/Moscow'), 'до чт 17.09 09:00')
})

const failure = (kind: FailureKind, title: string, hint?: string) =>
  new BffError({ kind, title, hint, signInAgain: kind === 'mail-auth-expired' || kind === 'session-gone' })

test('a failure is read by its kind, not by the endpoint that produced it', () => {
  const mail = errorText(failure('mail-auth-expired', 'mail authentication expired'))
  assert.match(mail.title, /почт/i)
  assert.equal(mail.signInAgain, true)

  const gone = errorText(failure('session-gone', 'no parent session for this browser'))
  assert.match(gone.title, /вход/i)
  assert.equal(gone.signInAgain, true)
})

test('no connection and an unsupported server say what to do; anything else is shown as the BFF wrote it', () => {
  assert.match(errorText(failure('sync-unreachable', 'https://server.test не отвечает')).title, /нет связи/i)
  assert.match(errorText(failure('not-supported', 'the url filter needs apiLevel 10')).title, /apiLevel 10/)
  assert.deepEqual(errorText(failure('bad-request', 'нет такой категории', 'обновите экран')),
    { title: 'нет такой категории', hint: 'обновите экран', signInAgain: false })
})

test('countdown shows hours, padded minutes and seconds and stops at zero', () => {
  assert.deepEqual([3 * 3600000, 3 * 3600000 - 1, 61500, 0, -1000].map(formatCountdown), ['3:00:00', '3:00:00', '0:01:02', '0:00:00', '0:00:00'])
})

// @tag:lift-limits
test('«+» and «−» on lifted limits step by the hour under a day left, by the day above', () => {
  assert.deepEqual([3600000, 24 * 3600000, 24 * 3600000 + 1].map((left) => liftStep(left, 0)), [3600000, 3600000, 24 * 3600000])
})

test('a ban closes its categories with every subcategory below them, and nothing beside', () => {
  const categories = [
    { id: 'readers', parentId: null },
    { id: 'games', parentId: 'readers' },
    { id: 'shooters', parentId: 'games' },
    { id: 'education', parentId: null },
    { id: 'school', parentId: 'education' }
  ]
  assert.deepEqual([...closedByBan(['readers'], categories)].sort(), ['games', 'readers', 'shooters'])
})

test('a badge shows the clock up to tomorrow, midnight as 24:00 and the weekday further on', () => {
  const now = moscow(14, 18, 20)
  assert.deepEqual([moscow(14, 21, 30), moscow(15, 0), moscow(15, 7), moscow(17, 9)].map((at) => shortUntil(at, now, 'Europe/Moscow')), ['21:30', '24:00', '07:00', 'чт 09:00'])
})

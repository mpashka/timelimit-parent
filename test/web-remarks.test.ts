// @tag:screen-remarks
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { FEEDBACK_TASK, remarkOf, SCREEN_TASK } from '../src/web/remarks.ts'

test('метка экрана называет задачу, в каталог которой ляжет замечание', () => {
  assert.equal(remarkOf('view/categories'), 'tim-95/view/categories')
  assert.equal(remarkOf('manage/schedules'), `${FEEDBACK_TASK}/manage/schedules`)
})

test('задача в метке — ключ тикета, который приёмник ищет по `tracker:`', () => {
  for (const [screen, task] of Object.entries({ ...SCREEN_TASK, unknown: FEEDBACK_TASK })) {
    assert.match(task, /^tim-\d+$/, `экран ${screen}`)
  }
})

test('в боевой сборке карандаша нет: `build` копирует этот файл как есть', () => {
  const page = readFileSync('src/web/static/index.html', 'utf8')
  assert.doesNotMatch(page, /remarks/)
})

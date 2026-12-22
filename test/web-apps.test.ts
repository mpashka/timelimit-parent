import assert from 'node:assert/strict'
import { test } from 'node:test'
import { quietService, type ServiceApp, showsQuietService } from '../src/web/app-service.ts'

const app = (over: Partial<ServiceApp> = {}): ServiceApp => ({ service: true, weekMs: 0, rule: null, ...over })

// @tag:app-service
test('a service app says nothing to the parent only without time and without a rule of its own', () => {
  assert.equal(quietService(app()), true)
  assert.equal(quietService(app({ weekMs: 60000 })), false)
  assert.equal(quietService(app({ rule: { hidden: false } })), false)
  assert.equal(quietService(app({ service: false })), false)
})

// @tag:app-service
test('narrowed to one category the list keeps service apps: «Разложить ›» leads here for exactly those', () => {
  assert.equal(showsQuietService({ only: true, allService: false, searching: false }), true)
  assert.equal(showsQuietService({ only: false, allService: false, searching: false }), false)
  assert.equal(showsQuietService({ only: false, allService: true, searching: false }), true)
  assert.equal(showsQuietService({ only: false, allService: false, searching: true }), true)
})

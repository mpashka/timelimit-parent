import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TimelimitApi } from '../src/core/api.ts'
import type { ServerDataStatus } from '../src/core/protocol.ts'
import { MemoryStorage, SyncClient } from '../src/core/session.ts'
import { applySettings, getSettingsApplyStatus, restoreSettings, SESSION_CATEGORY_TITLE } from '../src/core/settings-apply.ts'
import { fullStatus } from './helpers.ts'

// @tag:settings-apply

function fakeServer () {
  const calls: Array<{ path: string, body: any }> = []
  const server = { status: { ...fullStatus(), apiLevel: 17 } as ServerDataStatus, rejectPush: (_actions: any[]) => false }
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    const body = JSON.parse(String(init.body))
    calls.push({ path, body })
    if (path === '/sync/pull-status') return Response.json(server.status)
    if (path === '/parent/get-settings-apply-status') {
      return Response.json({ applied: false, devices: [{ deviceId: 'devC01', name: 'Tablet', state: 'applied' }, { deviceId: 'devC02', name: 'School tablet', state: 'pending', seen: 1764950400000, seenRounded: true }] })
    }
    if (path === '/sync/push-actions') return Response.json({ shouldDoFullSync: server.rejectPush(body.actions) })
    return Response.json({ shouldDoFullSync: false })
  }) as typeof fetch
  const storage = new MemoryStorage()
  const session = new SyncClient({ api: new TimelimitApi({ serverUrl: 'https://server.test/', fetchImpl }), subject: { kind: 'device', authToken: 'token', deviceId: 'devP01' }, storage, now: () => 5000 })
  const pushed = () => calls.filter((c) => c.path === '/sync/push-actions').flatMap((c) => c.body.actions)
  return { calls, server, storage, session, pushed }
}

async function lock (fake: ReturnType<typeof fakeServer>, apps: string[], urls: string[] = []) {
  const state = await fake.session.sync()
  const child = state.users.data.find((u) => u.id === 'child1')!
  return applySettings({ session: fake.session, storage: fake.storage, state, child, apps, urls })
}

test('lock --only sends one batch: clear, blocks, session apps, url filter, ping — numbered 000001', async () => {
  const fake = fakeServer()
  const result = await lock(fake, ['com.duolingo@School tablet', 'org.school@devC01'], ['wikipedia.org'])
  assert.equal(result.settingsStamp, '000001')
  assert.deepEqual(result.devices, ['devC01', 'devC02'])

  const items = fake.pushed()
  assert.ok(items.every((item: any) => item.integrity === 'device' && item.userId === 'parnt1'))
  assert.deepEqual(items.map((item: any) => item.sequenceNumber), items.map((_: unknown, i: number) => 5 + i))
  const sent = items.map((item: any) => [item.type, JSON.parse(item.encodedAction)])
  const created = sent.find(([, action]: any) => action.type === 'CREATE_CATEGORY')![1]
  assert.deepEqual(sent, [
    ['appLogic', { type: 'PING', deviceId: 'devC01', event: 'clear', token: '000001' }],
    ['appLogic', { type: 'PING', deviceId: 'devC02', event: 'clear', token: '000001' }],
    ['parent', { type: 'UPDATE_CATEGORY_TEMPORARILY_BLOCKED', categoryId: 'allow1', blocked: true }],
    ['parent', { type: 'UPDATE_CATEGORY_TEMPORARILY_BLOCKED', categoryId: 'games1', blocked: true }],
    ['parent', { type: 'UPDATE_CATEGORY_TEMPORARILY_BLOCKED', categoryId: 'study1', blocked: true }],
    ['parent', { type: 'UPDATE_CATEGORY_TEMPORARILY_BLOCKED', categoryId: 'yt0001', blocked: true }],
    ['parent', { type: 'CREATE_CATEGORY', childId: 'child1', categoryId: created.categoryId, title: 'Школа: сеанс' }],
    ['parent', { type: 'ADD_CATEGORY_APPS', categoryId: created.categoryId, packageNames: ['com.duolingo@devC02', 'org.school@devC01'] }],
    ['parent', { type: 'UPDATE_USER_URL_FILTER', userId: 'child1', enabled: true, allow: ['wikipedia.org'], block: ['*'] }],
    ['appLogic', { type: 'PING', deviceId: 'devC01', event: 'ping', token: '000001' }],
    ['appLogic', { type: 'PING', deviceId: 'devC02', event: 'ping', token: '000001' }]
  ])
})

test('lock --only sends no ping when the server dropped an action of the batch, and keeps the snapshot to restore', async () => {
  const fake = fakeServer()
  const isPing = (item: any) => JSON.parse(item.encodedAction).event === 'ping'
  fake.server.rejectPush = (actions) => actions.some((item) => JSON.parse(item.encodedAction).type === 'ADD_CATEGORY_APPS')
  await assert.rejects(lock(fake, ['org.school@devC01']), /000001/)
  assert.equal(fake.pushed().filter(isPing).length, 0)
  fake.server.rejectPush = () => false
  const state = await fake.session.sync()
  const restored = await restoreSettings({ session: fake.session, storage: fake.storage, state, settingsStamp: '000001' })
  assert.equal(restored.settingsStamp, '000001')
})

test('lock --only sends pings in a second push after the settings were accepted', async () => {
  const fake = fakeServer()
  await lock(fake, ['org.school@devC01'])
  const pushes = fake.calls.filter((c) => c.path === '/sync/push-actions').map((c) => c.body.actions.map((i: any) => JSON.parse(i.encodedAction).event))
  assert.equal(pushes.length, 2)
  assert.deepEqual(pushes[1], ['ping', 'ping'])
})

test('--only entry without @device is refused', async () => {
  const fake = fakeServer()
  await assert.rejects(lock(fake, ['com.duolingo']), /bad app "com.duolingo"/)
  assert.equal(fake.pushed().length, 0)
})

test('the session category must be a root category', async () => {
  const fake = fakeServer()
  const base = (id: string) => fake.server.status.categoryBase!.find((c) => c.categoryId === id)!
  fake.server.status.categoryBase!.push({ ...base('allow1'), categoryId: 'sess01', title: SESSION_CATEGORY_TITLE, tempBlocked: false, parentCategoryId: 'study1' })
  await assert.rejects(lock(fake, ['org.school@devC01']), /root category/)
  assert.equal(fake.pushed().length, 0)
})

test('applied asks the server for the child of the snapshot and marks earlier numbers superseded', async () => {
  const fake = fakeServer()
  await lock(fake, ['org.school@devC01'])
  const state = await fake.session.sync()
  await assert.rejects(lock(fake, ['org.school@devC01']), /000001 are still applied/)
  await restoreSettings({ session: fake.session, storage: fake.storage, state, settingsStamp: '000001' })
  await lock(fake, ['org.school@devC01'])

  const latest = await getSettingsApplyStatus({ session: fake.session, storage: fake.storage, state, settingsStamp: '000002' })
  assert.deepEqual(fake.calls.at(-1), {
    path: '/parent/get-settings-apply-status',
    body: { deviceAuthToken: 'token', parentUserId: 'parnt1', parentPasswordSecondHash: 'device', userId: 'child1', settingsStamp: '000002' }
  })
  assert.deepEqual(latest, {
    applied: false,
    superseded: false,
    devices: [{ deviceId: 'devC01', name: 'Tablet', state: 'applied' }, { deviceId: 'devC02', name: 'School tablet', state: 'pending', seen: 1764950400000, seenRounded: true }]
  })
  const earlier = await getSettingsApplyStatus({ session: fake.session, storage: fake.storage, state, settingsStamp: '000001' })
  assert.equal(earlier.superseded, true)
})

test('restore gives back only what is still ours and names what a parent changed', async () => {
  const fake = fakeServer()
  const base = (id: string) => fake.server.status.categoryBase!.find((c) => c.categoryId === id)!
  const apps = (id: string) => fake.server.status.categoryApp!.find((c) => c.categoryId === id)!
  base('study1').tempBlocked = true
  apps('study1').apps.push('org.school@devC02')

  await lock(fake, ['org.school@devC02', 'com.duolingo@devC02'])
  const sessionId = fake.pushed().map((item: any) => JSON.parse(item.encodedAction)).find((a: any) => a.type === 'CREATE_CATEGORY').categoryId
  for (const id of ['allow1', 'yt0001']) base(id).tempBlocked = true
  fake.server.status.categoryBase!.push({ ...base('allow1'), categoryId: sessionId, title: SESSION_CATEGORY_TITLE, tempBlocked: false })
  fake.server.status.categoryApp!.push({ categoryId: sessionId, apps: ['org.school@devC02'], version: 'a005' })
  apps('study1').apps.pop()
  apps('allow1').apps.push('com.duolingo@devC02')
  fake.server.status.users!.data.find((u) => u.id === 'child1')!.urlFilter = { enabled: true, allow: [], block: ['*'] }

  const before = fake.pushed().length
  const state = await fake.session.sync()
  const { notes } = await restoreSettings({ session: fake.session, storage: fake.storage, state, settingsStamp: '000001' })
  assert.deepEqual(fake.pushed().slice(before).map((item: any) => JSON.parse(item.encodedAction)), [
    { type: 'UPDATE_CATEGORY_TEMPORARILY_BLOCKED', categoryId: 'allow1', blocked: false },
    { type: 'UPDATE_CATEGORY_TEMPORARILY_BLOCKED', categoryId: 'yt0001', blocked: false },
    { type: 'ADD_CATEGORY_APPS', categoryId: 'study1', packageNames: ['org.school@devC02'] },
    { type: 'UPDATE_USER_URL_FILTER', userId: 'child1', enabled: false, allow: [], block: [] },
    { type: 'PING', deviceId: 'devC01', event: 'clear', token: '000001' },
    { type: 'PING', deviceId: 'devC02', event: 'clear', token: '000001' }
  ])
  assert.deepEqual(notes, [
    'category "Игры" was unblocked or blocked until a time by a parent — left as is',
    'com.duolingo@devC02 is no longer in "Школа: сеанс": a parent moved it — left as is'
  ])
})

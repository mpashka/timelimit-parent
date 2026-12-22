import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import bcrypt from 'bcryptjs'
import { TimelimitApi } from '../../src/core/api.ts'
import { addBanActions, readBans, replaceBanActions } from '../../src/core/bans.ts'
import { ApiError } from '../../src/core/errors.ts'
import { exportChild, overlayConfigs, planImport, type PortableConfig } from '../../src/core/config.ts'
import { isId } from '../../src/core/ids.ts'
import {
  addChild, allowCategoryUntil, allowChildUntil, grantExtraTime, limitApp, lockChild, renameCategory, revokeExtraTime, setDailyLimit, setUrlFilter, undoLimitApp, unlockChild
} from '../../src/core/operations.ts'
import { hashParentPassword } from '../../src/core/password.ts'
import { MemoryStorage, SyncClient } from '../../src/core/session.ts'
import { applySettings, getSettingsApplyStatus, restoreSettings, SESSION_CATEGORY_TITLE } from '../../src/core/settings-apply.ts'
import { childCategories, type FamilyState } from '../../src/core/state.ts'
import { localTime } from '../../src/shared/time.ts'

// @tag:parent-console
// End-to-end against a real timelimit-server started from TIMELIMIT_E2E_SERVER_DIR (built, `npm run build:json && tsc`).

const serverDir = process.env.TIMELIMIT_E2E_SERVER_DIR
if (!serverDir) {
  throw new Error('TIMELIMIT_E2E_SERVER_DIR is not set: point it at a built timelimit-server checkout of branch parent-console (see docs/parent-console.md, "Сквозной набор")')
}

const TIME_ZONE = 'Europe/Moscow'
const PASSWORD = 'parent-e2e-password'
const mail = `parent-${Date.now()}@example.com`

let server: ChildProcess
let output = ''
let dataDir: string
let api: TimelimitApi
let session: SyncClient
let childId: string
let newFamilyToken: string

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number }
    probe.close(() => resolve(port))
  }).on('error', reject)
})

async function waitFor<T> (what: string, check: () => T | undefined, timeoutMs = 20000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value !== undefined) return value
    if (server.exitCode !== null) throw new Error(`server exited with ${server.exitCode} while waiting for ${what}; output:\n${output.slice(-2000)}`)
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; server output:\n${output.slice(-2000)}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** The server sends at most 2 codes per address in 5 minutes. NODE_ENV=development makes the server print every mail as JSON, login code included. */
async function mailAuthToken (address = mail): Promise<string> {
  const offset = output.length
  const mailLoginToken = await api.sendMailLoginCode({ mail: address, locale: 'en' })
  const code = await waitFor('login code in server output', () => /"code": "([^"]+)"/.exec(output.slice(offset))?.[1])
  return api.signInByMailCode({ mailLoginToken, receivedCode: code })
}

const categoryByTitle = (state: FamilyState, title: string) => {
  const category = childCategories(state, childId).find((c) => c.base.title === title)
  assert.ok(category, `category "${title}" in the pulled state`)
  return category
}

const child = (state: FamilyState) => state.users.data.find((u) => u.id === childId)!

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'timelimit-e2e-'))
  const port = await freePort()
  server = spawn(process.execPath, ['build/index.js'], {
    cwd: serverDir,
    env: { ...process.env, NODE_ENV: 'development', PORT: String(port), DATABASE_URL: process.env.TIMELIMIT_E2E_DATABASE_URL ?? `sqlite://${join(dataDir, 'e2e.db')}` },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  server.stdout!.on('data', (chunk) => { output += String(chunk) })
  server.stderr!.on('data', (chunk) => { output += String(chunk) })
  await waitFor('"ready" from the server', () => /^ready$/m.test(output) ? true : undefined, 60000)
  api = new TimelimitApi({ serverUrl: `http://127.0.0.1:${port}` })
})

after(() => {
  server?.kill()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('a new mail address has no family', async () => {
  newFamilyToken = await mailAuthToken()
  const status = await api.getStatusByMailAuthToken({ mailAuthToken: newFamilyToken })
  assert.equal(status.status, 'without family')
  assert.equal(status.mail, mail)
  assert.equal(status.canCreateFamily, true)
})

test('create family with client-side password hashes, reusing the token of the status check', async () => {
  const result = await api.createFamily({
    mailAuthToken: newFamilyToken,
    password: await hashParentPassword(PASSWORD),
    parentName: 'Parent',
    deviceName: 'e2e console',
    timeZone: TIME_ZONE
  })
  const parent = result.data.users!.data.find((u) => u.type === 'parent')!
  assert.equal(parent.name, 'Parent')
  assert.equal(parent.mail, mail)
  assert.ok(bcrypt.compareSync(PASSWORD, parent.password!), 'the stored hash unlocks with the password, as BCrypt.checkpw on the child device does')
  assert.equal(result.data.devices!.data.find((d) => d.deviceId === result.ownDeviceId)?.currentUserId, parent.id)
  session = new SyncClient({ api, subject: { kind: 'device', authToken: result.deviceAuthToken, deviceId: result.ownDeviceId }, storage: new MemoryStorage() })
})

test('the mail now has a family and a second console signs into it', async () => {
  const token = await mailAuthToken()
  assert.equal((await api.getStatusByMailAuthToken({ mailAuthToken: token })).status, 'with family')
  await assert.rejects(
    api.createFamily({ mailAuthToken: token, password: await hashParentPassword(PASSWORD), parentName: 'Other', deviceName: 'x', timeZone: TIME_ZONE }),
    (ex: unknown) => ex instanceof ApiError && ex.status === 409 && /sign in instead/.test(ex.hint ?? '')
  )
  const second = await api.signInIntoFamily({ mailAuthToken: token, deviceName: 'e2e second console' })
  assert.equal(second.data.devices!.data.length, 2)
})

test('add a child with default categories', async () => {
  const plan = addChild({ name: 'Kid', timeZone: TIME_ZONE })
  childId = plan.childId
  const { state } = await session.push(plan.actions)
  assert.equal(child(state).type, 'child')
  assert.deepEqual(childCategories(state, childId).map((c) => c.base.title), ['Разрешено', 'Игры'])
})

test('categories from a config: apps, limits and bans', async () => {
  const config: PortableConfig = {
    format: 'timelimit-parent/config@1',
    categories: [
      { title: 'Игры', apps: ['com.game'], limits: [{ days: 'all', minutes: 60 }] },
      { title: 'Учёба', apps: ['org.school'], bans: [{ days: 'mo-fr', from: '21:00', to: '07:00' }] },
      { title: 'YouTube', parent: 'Игры', apps: ['com.google.android.youtube'] }
    ]
  }
  const { state } = await session.push(planImport({ state: await session.sync(), target: { childId }, config }).actions)
  assert.deepEqual(categoryByTitle(state, 'Игры').apps, ['com.game'])
  assert.equal(categoryByTitle(state, 'YouTube').base.parentCategoryId, categoryByTitle(state, 'Игры').id)
  assert.deepEqual(readBans([categoryByTitle(state, 'Учёба')]).map((b) => [b.days, b.start, b.end, b.hard]), [[31, 1260, 419, true]])
  assert.equal(planImport({ state, target: { childId }, config }).actions.length, 0, 'importing the same config again changes nothing')
})

test('ban on several categories', async () => {
  const before = await session.sync()
  const targets = [categoryByTitle(before, 'Игры'), categoryByTitle(before, 'YouTube')]
  const { state } = await session.push(addBanActions(targets, { days: 127, start: 780, end: 839, hard: false }))
  const bans = readBans([categoryByTitle(state, 'Игры'), categoryByTitle(state, 'YouTube')])
  assert.deepEqual(bans.map((b) => [b.days, b.start, b.end, b.hard, b.categoryIds.length]), [[127, 780, 839, false, 2]])
})

test('daily limit and per-app limit', async () => {
  let state = (await session.push(setDailyLimit({ category: categoryByTitle(await session.sync(), 'YouTube'), minutes: 45 }))).state
  assert.deepEqual(categoryByTitle(state, 'YouTube').rules.filter((r) => r.maxTime > 0).map((r) => r.maxTime), [45 * 60000])
  state = (await session.push(limitApp({ state, childId, packageName: 'org.school', minutes: 20, title: 'School app' }))).state
  const sub = categoryByTitle(state, 'School app')
  assert.equal(sub.base.parentCategoryId, categoryByTitle(state, 'Учёба').id)
  assert.deepEqual(sub.apps, ['org.school'])
  assert.deepEqual(categoryByTitle(state, 'Учёба').apps, [], 'the server moves the app out of its previous category')
})

test('grant extra time, allow a category, allow everything', async () => {
  const now = Date.now()
  let state = await session.sync()
  state = (await session.push(grantExtraTime({ state, category: categoryByTitle(state, 'Игры'), minutes: 15, now }))).state
  assert.equal(categoryByTitle(state, 'Игры').base.extraTime, 15 * 60000)
  assert.equal(categoryByTitle(state, 'Игры').base.extraTimeDay, localTime(now, TIME_ZONE).dayOfEpoch)
  state = (await session.push(allowCategoryUntil({ state, category: categoryByTitle(state, 'YouTube'), until: now + 20 * 60000, now }))).state
  assert.equal(categoryByTitle(state, 'YouTube').base.dlu, Math.round(now + 20 * 60000))
  assert.equal(categoryByTitle(state, 'Игры').base.dlu, Math.round(now + 20 * 60000))
  state = (await session.push(allowChildUntil(child(state), now + 30 * 60000))).state
  assert.equal(child(state).disableLimitsUntil, Math.round(now + 30 * 60000))
})

test('lock and unlock the child', async () => {
  const until = Date.now() + 60 * 60000
  let state = await session.sync()
  state = (await session.push(lockChild({ state, child: child(state), until }))).state
  const roots = childCategories(state, childId).filter((c) => c.base.parentCategoryId === '')
  assert.ok(roots.length > 0 && roots.every((c) => c.base.tempBlocked && c.base.tempBlockTime === Math.round(until)))
  state = (await session.push(unlockChild({ state, child: child(state) }))).state
  assert.ok(childCategories(state, childId).every((c) => !c.base.tempBlocked))
})

test('undo: revoke extra time, undo an app limit, delete a ban', async () => {
  const now = Date.now()
  let state = await session.sync()
  state = (await session.push(revokeExtraTime({ state, category: categoryByTitle(state, 'Игры'), minutes: 15, now }))).state
  assert.equal(categoryByTitle(state, 'Игры').base.extraTime, 0)

  const actions = limitApp({ state, childId, packageName: 'com.game', minutes: 10, title: 'Game' })
  state = (await session.push(actions)).state
  assert.deepEqual(categoryByTitle(state, 'Game').apps, ['com.game'])
  state = (await session.push(undoLimitApp({ state, childId, packageName: 'com.game', previousCategoryId: categoryByTitle(state, 'Игры').id }))).state
  assert.equal(childCategories(state, childId).some((c) => c.base.title === 'Game'), false)
  assert.deepEqual(categoryByTitle(state, 'Игры').apps, ['com.game'])

  const categories = childCategories(state, childId)
  const soft = readBans(categories).find((b) => !b.hard)!
  state = (await session.push(replaceBanActions({ categories, removeRuleIds: soft.ruleRefs.map((r) => r.ruleId), ban: soft, categoryIds: [] }))).state
  assert.equal(readBans(childCategories(state, childId)).some((b) => !b.hard), false)
})

test('template overlay on every root category except the excluded one', async () => {
  const load = (name: string) => JSON.parse(readFileSync(new URL(`../../../templates/${name}.json`, import.meta.url), 'utf8')) as PortableConfig
  const state = await session.sync()
  const { state: after } = await session.push(planImport({ state, target: { childId }, config: overlayConfigs([load('ночь')]) }).actions)
  const night = readBans(childCategories(after, childId)).filter((b) => b.start === 1260 && b.end === 419 && b.days === 0b1001111)
  assert.equal(night.length, 1, JSON.stringify(readBans(childCategories(after, childId))))
  const titles = night[0].categoryIds.map((id) => childCategories(after, childId).find((c) => c.id === id)!.base.title).sort()
  assert.deepEqual(titles, ['Игры', 'Учёба'])
})

test('url filter', async () => {
  const state = await session.sync()
  assert.equal(state.apiLevel >= 10, true, `server apiLevel ${state.apiLevel}: the parent-console branch is needed`)
  const filter = { enabled: true, allow: ['wikipedia.org'], block: ['*', 'google.com/search'] }
  assert.deepEqual(child((await session.push(setUrlFilter({ state, childId, filter }))).state).urlFilter, filter)
})

test('export and import as a new child round-trip', async () => {
  const state = await session.sync()
  const exported = exportChild(state, childId)
  const plan = planImport({ state, target: { newChild: { name: 'Twin' } }, config: exported })
  const { state: after } = await session.push(plan.actions)
  const copy = exportChild(after, plan.childId)
  assert.deepEqual({ ...copy, child: { ...copy.child!, name: 'Kid' } }, exported)
})

test('add-device token lets a child device join the family', async () => {
  const { token, deviceId } = await session.createAddDeviceToken()
  assert.equal(token.split(' ').length, 5)
  assert.ok(isId(deviceId))
  const response = await fetch(`${api.serverUrl}/child/add-device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ registerToken: token.toUpperCase(), childDevice: { model: 'e2e tablet' }, deviceName: 'Tablet', clientLevel: 3 })
  })
  assert.equal(response.status, 200, await response.clone().text())
  const device = (await session.sync()).devices.data.find((d) => d.deviceId === deviceId)
  assert.equal(device?.name, 'Tablet')
  assert.equal(device?.currentUserId, '')
  const reused = await fetch(`${api.serverUrl}/child/add-device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ registerToken: token, childDevice: { model: 'e2e tablet' }, deviceName: 'Tablet 2', clientLevel: 3 })
  })
  assert.equal(reused.status, 401, 'a token works once')
})

// @tag:app-service
test('a tablet that sends an app icon has that app on its home screen, and only that tablet', async () => {
  const { token, deviceId } = await session.createAddDeviceToken()
  const joined = await fetch(`${api.serverUrl}/child/add-device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ registerToken: token, childDevice: { model: 'e2e tablet' }, deviceName: 'Icon tablet', clientLevel: 3 })
  })
  const { deviceAuthToken } = await joined.json() as { deviceAuthToken: string }
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
  const report = { type: 'REPORT_APP_ICONS', items: [{ packageName: 'com.e2e.game', title: 'Game', icon: png, versionCode: 1 }] }
  for (const sequenceNumber of [1, 2]) {
    await api.pushActions({ deviceAuthToken, actions: [{ type: 'appLogic', encodedAction: JSON.stringify(report), sequenceNumber, integrity: '', userId: '' }] })
  }
  const launchable = await session.launchableApps()
  assert.deepEqual(launchable.filter((item) => item.packageName === 'com.e2e.game'), [{ deviceId, packageName: 'com.e2e.game' }], 'one pair, however often the icon comes')
})

// @tag:child-request
test('a tablet asks for a whole category: one waiting request, «app» is refused, «category» opens it', async () => {
  const { token, deviceId } = await session.createAddDeviceToken()
  const joined = await fetch(`${api.serverUrl}/child/add-device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ registerToken: token, childDevice: { model: 'e2e tablet' }, deviceName: 'Asking tablet', clientLevel: 7 })
  })
  const { deviceAuthToken } = await joined.json() as { deviceAuthToken: string }
  const { state } = await session.push([{ type: 'SET_DEVICE_USER', deviceId, userId: childId }])
  const categoryId = categoryByTitle(state, 'Игры').id
  let sequenceNumber = 0
  const ask = async (requestId: string, asked: string) => (await api.pushActions({
    deviceAuthToken,
    actions: [{
      type: 'appLogic', sequenceNumber: ++sequenceNumber, integrity: '', userId: '',
      encodedAction: JSON.stringify({ type: 'CREATE_CHILD_REQUEST', requestId, packageName: '', categoryId: asked, word: 'с Петей' })
    }]
  })).shouldDoFullSync
  assert.equal(await ask('cat001', categoryId), false)
  assert.equal(await ask('cat002', categoryId), true, 'a second request for the same category is refused')
  assert.equal(await ask('cat003', 'nocat1'), true, 'a category the child does not have is refused')

  const waiting = await session.sync()
  assert.deepEqual(child(waiting).requests?.map((item) => [item.id, item.packageName, item.categoryId, item.word]), [['cat001', '', categoryId, 'с Петей']])

  const until = Date.now() + 30 * 60_000
  await session.push([{ type: 'ANSWER_CHILD_REQUEST', requestId: 'cat001', answer: 'app', until, word: '' }]).catch(() => undefined)
  const stillWaiting = await session.sync()
  assert.equal(child(stillWaiting).requests?.[0].answer, undefined, '«app» does not answer a request for a category')

  const { state: answered } = await session.push([{ type: 'ANSWER_CHILD_REQUEST', requestId: 'cat001', answer: 'category', until, word: '' }])
  assert.equal(child(answered).requests?.[0].answer?.kind, 'category')
  assert.equal(categoryByTitle(answered, 'Игры').base.dlu, until)
})

// @tag:device-flags
test('device flags: each change touches only its own bits', async () => {
  const tablet = (await session.sync()).devices.data.find((d) => d.name === 'Tablet')!
  const flag = (mask: number, on: boolean) => session.push([{ type: 'UPDATE_DEVICE_EXPERIMENTAL_FLAGS', deviceId: tablet.deviceId, mask, value: on ? mask : 0 }])
  const flags = async () => (await session.sync()).devices.data.find((d) => d.deviceId === tablet.deviceId)!.exFlags
  assert.equal(tablet.exFlags, 0)
  await flag(0x2, true)
  await flag(0x400, true)
  assert.equal(await flags(), 0x402)
  await flag(0x2, false)
  assert.equal(await flags(), 0x400)
})

// @tag:child-homescreen @tag:app-hidden
test('device launcher, a hidden app rule and a hidden category come back from the server', async () => {
  const tablet = (await session.sync()).devices.data.find((d) => d.name === 'Tablet')!
  assert.equal(tablet.launcher, '')
  await session.push([{ type: 'UPDATE_DEVICE_LAUNCHER', deviceId: tablet.deviceId, packageName: 'app.lawnchair' }])
  assert.equal((await session.sync()).devices.data.find((d) => d.deviceId === tablet.deviceId)!.launcher, 'app.lawnchair')
  const rules = async () => (await session.sync()).users.data.find((user) => user.id === childId)!.appRules
  await session.push([{ type: 'SET_APP_RULE', userId: childId, packageName: 'com.e2e.hidden', days: 127, limitMinutes: -1, hidden: true }])
  assert.equal((await rules())?.find((rule) => rule.packageName === 'com.e2e.hidden')?.hidden, true, 'a hidden rule with no days or limit is kept')
  await session.push([{ type: 'SET_APP_RULE', userId: childId, packageName: 'com.e2e.hidden', days: 127, limitMinutes: -1 }])
  assert.equal((await rules())?.find((rule) => rule.packageName === 'com.e2e.hidden'), undefined, 'without hidden it is no rule')
  const category = categoryByTitle(await session.sync(), 'Игры')
  await session.push([{ type: 'UPDATE_CATEGORY_FLAGS', categoryId: category.id, modified: 2, values: 2 }])
  assert.equal(((await session.sync({ full: true })).categories[category.id].base!.flags & 2), 2)
})

// @tag:category-limits
test('a category title in any language with emoji comes back from the server exactly as typed', async () => {
  const id = categoryByTitle(await session.sync(), 'YouTube').id
  const title = 'Видео и мультики 🎬📺 — ёжик'
  await session.push(renameCategory({ category: categoryByTitle(await session.sync(), 'YouTube'), title }))
  assert.equal((await session.sync({ full: true })).categories[id].base?.title, title, 'a full sync reads back the same text')
  const longest = '🎮'.repeat(255)
  await session.push(renameCategory({ category: categoryByTitle(await session.sync(), title), title: longest }))
  assert.equal((await session.sync({ full: true })).categories[id].base?.title, longest, '255 characters of four bytes each fit')
  const stored = categoryByTitle(await session.sync(), longest)
  assert.throws(() => renameCategory({ category: stored, title: longest + '🎮' }), /255/)
  await session.push(renameCategory({ category: stored, title: 'YouTube' }))
})

// @tag:settings-apply
// The test plays the tablet: on a real one Android answers PONG in the same transaction that writes the settings.
test('settings apply: PING from the CLI, PONG from the tablet, applied, a newer number, restore', async () => {
  const storage = new MemoryStorage()
  const tabletName = 'Apply tablet'
  const { token, deviceId } = await session.createAddDeviceToken()
  const joined = await fetch(`${api.serverUrl}/child/add-device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ registerToken: token, childDevice: { model: 'e2e tablet' }, deviceName: tabletName, clientLevel: 7 })
  })
  const { deviceAuthToken } = await joined.json() as { deviceAuthToken: string }
  await session.push([{ type: 'SET_DEVICE_USER', deviceId, userId: childId }])

  let tabletSequence = 0
  const tabletPull = () => api.pullStatus({ deviceAuthToken, status: { devices: '', apps: {}, categories: {}, users: '', clientLevel: 7 } })
  const tabletPong = async (parentDeviceId: string, settingsStamp: string) => {
    const action = { type: 'PING', deviceId: parentDeviceId, event: 'pong', token: settingsStamp }
    await api.pushActions({ deviceAuthToken, actions: [{ type: 'appLogic', encodedAction: JSON.stringify(action), sequenceNumber: ++tabletSequence, integrity: '', userId: '' }] })
  }
  const status = async (settingsStamp: string) => getSettingsApplyStatus({ session, storage, state: await session.sync(), settingsStamp })
  const apply = async (apps: string[]) => {
    const state = await session.sync()
    return applySettings({ session, storage, state, child: child(state), apps, urls: ['wikipedia.org'] })
  }
  const parentDeviceId = (session as unknown as { subject: { deviceId: string } }).subject.deviceId

  // (1) lock --only: the category is blocked, nobody answered yet
  const before = await session.sync()
  const rootsBefore = childCategories(before, childId).map((c) => ({ id: c.id, tempBlocked: c.base.tempBlocked, tempBlockTime: c.base.tempBlockTime }))
  const first = await apply([`com.e2e.lesson@${deviceId}`])
  assert.equal(first.settingsStamp, '000001')
  assert.ok(first.devices.includes(deviceId))
  let state = await session.sync()
  assert.ok(childCategories(state, childId).some((c) => c.base.title === SESSION_CATEGORY_TITLE && c.apps.includes(`com.e2e.lesson@${deviceId}`)))
  assert.ok(childCategories(state, childId).filter((c) => c.base.title !== SESSION_CATEGORY_TITLE).every((c) => c.base.tempBlocked))
  let result = await status(first.settingsStamp)
  assert.equal(result.applied, false)
  const entry = result.devices.find((d) => d.deviceId === deviceId)!
  assert.equal(entry.name, tabletName)
  assert.equal(entry.state, 'pending')
  assert.equal(typeof entry.seen, 'number')

  // (2) the tablet pulls, sees the ping with the number, answers with PONG
  const pulled = await tabletPull()
  assert.deepEqual(pulled.pings, [{ deviceId: parentDeviceId, type: 'ping', token: first.settingsStamp }])
  await tabletPong(parentDeviceId, first.settingsStamp)
  result = await status(first.settingsStamp)
  assert.equal(result.devices.find((d) => d.deviceId === deviceId)!.state, 'applied')
  assert.equal(result.applied, result.devices.every((d) => d.state === 'applied'))
  assert.deepEqual((await tabletPull()).pings ?? [], [], 'the answered ping is gone')

  // (3) a number this console never issued is refused; the answer to an old number does not confirm a newer one
  await assert.rejects(getSettingsApplyStatus({ session, storage, state, settingsStamp: '000002' }), /no settings 000002/)
  await restoreSettings({ session, storage, state: await session.sync(), settingsStamp: first.settingsStamp })
  const second = await apply([`com.e2e.lesson@${deviceId}`])
  assert.equal(second.settingsStamp, '000002')
  result = await status(second.settingsStamp)
  assert.equal(result.devices.find((d) => d.deviceId === deviceId)!.state, 'pending', 'the answer to 000001 does not confirm 000002')
  assert.equal(result.applied, false)
  const old = await status(first.settingsStamp)
  assert.equal(old.superseded, true)
  assert.equal(old.devices.find((d) => d.deviceId === deviceId)!.state, 'unknown', 'the ping of 000001 was cleared')
  await tabletPong(parentDeviceId, second.settingsStamp)
  assert.equal((await status(second.settingsStamp)).devices.find((d) => d.deviceId === deviceId)!.state, 'applied')

  // (4) restore gives the categories back as they were
  await restoreSettings({ session, storage, state: await session.sync(), settingsStamp: second.settingsStamp })
  state = await session.sync()
  for (const was of rootsBefore) {
    const now = childCategories(state, childId).find((c) => c.id === was.id)!
    assert.deepEqual({ tempBlocked: now.base.tempBlocked, tempBlockTime: now.base.tempBlockTime }, { tempBlocked: was.tempBlocked, tempBlockTime: was.tempBlockTime }, now.base.title)
  }
  assert.deepEqual(childCategories(state, childId).find((c) => c.base.title === SESSION_CATEGORY_TITLE)?.apps ?? [], [])
  assert.deepEqual(child(state).urlFilter, before.users.data.find((u) => u.id === childId)!.urlFilter)

  // (5) a parent session token sends no pings: the server answers 400
  // the mail address allows 2 codes in 5 minutes and this run used them: a session of a second family stands in
  const other = await api.createFamilyWithSession({
    mailAuthToken: await mailAuthToken(`session-${mail}`), password: await hashParentPassword(PASSWORD), parentName: 'Session parent', timeZone: TIME_ZONE
  })
  await assert.rejects(
    api.getSettingsApplyStatus({ deviceAuthToken: other.sessionToken, parentId: other.userId, userId: other.userId, settingsStamp: first.settingsStamp }),
    (ex: unknown) => ex instanceof ApiError && ex.status === 400
  )
})

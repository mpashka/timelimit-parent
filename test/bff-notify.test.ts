import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { TimelimitApi } from '../src/core/api.ts'
import { Bff } from '../src/bff/server.ts'
import { BffStore } from '../src/bff/store.ts'
import { describeUserAgent, type PushSubscription } from '../src/bff/push.ts'
import { childRequestText } from '../src/bff/telegram.ts'
import { fullStatus } from './helpers.ts'

// @tag:child-request-notify

const SECRET = 'webhook-secret'
const SERVER_GROUP = '-1001111111111'
const OTHER_GROUP = '-1002222222222'
const notice = { familyId: 'fam1', requestId: 'req1', childId: 'child1', childName: 'Алиса', deviceName: 'Y700', appTitle: 'Roblox', categoryTitle: 'Игры', word: 'доиграть' }
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'

/** Telegram as the bot sees it: in the server's group and in one more. */
function fakeTelegram () {
  const sent: Array<{ chatId: string, text: string }> = []
  const groups: Record<string, string> = { [SERVER_GROUP]: 'Родители', [OTHER_GROUP]: 'Мама и папа' }
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const method = new URL(url).pathname.split('/').pop()
    const body = JSON.parse(String(init.body))
    if (method === 'getMe') return Response.json({ ok: true, result: { username: 'family_bot' } })
    const title = groups[String(body.chat_id)]
    if (title === undefined) return Response.json({ ok: false, description: 'Bad Request: chat not found' }, { status: 400 })
    if (method === 'getChat') return Response.json({ ok: true, result: { id: Number(body.chat_id), title, type: 'supergroup' } })
    sent.push({ chatId: String(body.chat_id), text: body.text })
    return Response.json({ ok: true, result: {} })
  }) as typeof fetch
  return { sent, fetchImpl }
}

async function startBff ({ role }: { role?: 'manager' | 'member' } = {}) {
  const syncServer = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    const body = JSON.parse(String(init.body))
    if (path === '/session/sign-in') return Response.json({ sessionToken: 's:' + 'a'.repeat(32), sessionId: 'sess01', familyId: 'fam1', userId: 'parnt1' })
    if (path === '/sync/pull-status') {
      if (body.status.users !== '') return Response.json({ apiLevel: 11, fullVersion: 1 })
      const status = fullStatus()
      if (role) status.users!.data.find((user) => user.id === 'parnt1')!.adultRole = role
      const tablet = status.devices!.data.find((device) => device.deviceId === 'devC01')!
      status.devices!.data.push(
        { ...tablet, deviceId: 'devP02', name: 'Pixel', currentUserId: 'parnt1', isUserKeptSignedIn: true },
        { ...tablet, deviceId: 'devP03', name: 'Tab', currentUserId: 'parnt1', isUserKeptSignedIn: false }
      )
      return Response.json(status)
    }
    return Response.json({})
  }) as typeof fetch
  const telegram = fakeTelegram()
  const pushed: Array<{ endpoint: string, payload: any }> = []
  const bff = new Bff({
    store: new BffStore(':memory:'),
    api: new TimelimitApi({ serverUrl: 'https://server.test', fetchImpl: syncServer }),
    push: { publicKey: 'BPublicKey', privateKey: 'private', subject: 'mailto:parent@example.com' },
    pushSend: async (subscription: PushSubscription, payload: string) => { pushed.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) }) },
    childRequestSecret: SECRET,
    telegram: { botToken: 'token', defaultChatId: SERVER_GROUP, consoleUrl: 'https://family.test/console/', fetch: telegram.fetchImpl }
  })
  await bff.listen(0)
  after(() => bff.close())
  const base = `http://127.0.0.1:${(bff.server.address() as { port: number }).port}`
  let cookie = ''
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': ANDROID_CHROME, ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const setCookie = response.headers.get('set-cookie')
    if (setCookie) cookie = setCookie.split(';')[0]
    return { status: response.status, body: await response.json() as any }
  }
  await call('/api/signin/session', { mailAuthToken: 'mail-token' })
  const childRequest = () => call('/internal/child-request', notice, { 'X-Child-Request-Secret': SECRET })
  const settings = async () => (await call('/api/view/notify')).body.data
  return { call, childRequest, settings, sent: telegram.sent, pushed }
}

test('a child request goes to the Telegram group of the settings only while Telegram is on', async () => {
  const { call, childRequest, sent } = await startBff()

  assert.equal((await childRequest()).body.telegram, 'sent')
  assert.deepEqual(sent, [{ chatId: SERVER_GROUP, text: 'Алиса просит Roblox\nКатегория: Игры\n«доиграть»\nУстройство: Y700\nhttps://family.test/console/#/requests' }])

  assert.equal((await call('/api/intent/notify-telegram', { enabled: false })).status, 200)
  sent.length = 0
  assert.equal((await childRequest()).body.telegram, 'off')
  assert.equal(sent.length, 0)

  assert.equal((await call('/api/intent/notify-telegram', { enabled: true, chatId: OTHER_GROUP })).status, 200)
  await childRequest()
  assert.deepEqual(sent.map((message) => message.chatId), [OTHER_GROUP])
})

test('a new group is taken only once the bot sees it', async () => {
  const { call, settings } = await startBff()
  assert.deepEqual((await settings()).telegram, { enabled: true, chatId: SERVER_GROUP, chat: 'Родители', problem: null, bot: '@family_bot' })

  const refused = await call('/api/intent/notify-telegram', { chatId: '-1009999999999' })
  assert.equal(refused.status, 400)
  assert.match(refused.body.error.title, /chat not found/)
  assert.match(refused.body.error.hint, /@family_bot/)
  assert.equal((await call('/api/intent/notify-telegram', { chatId: 'my group' })).status, 400)

  assert.equal((await call('/api/intent/notify-telegram', { chatId: OTHER_GROUP, view: 'notify' })).body.data.telegram.chat, 'Мама и папа')
})

test('test sends reach the group and every browser, and a removed browser gets no more', async () => {
  const { call, childRequest, settings, sent, pushed } = await startBff()
  await call('/api/push/subscribe', { endpoint: 'https://push.example/phone', keys: { p256dh: 'p', auth: 'a' } })

  assert.equal((await call('/api/intent/notify-telegram-test', {})).status, 200)
  assert.deepEqual(sent.map((message) => message.chatId), [SERVER_GROUP])
  assert.equal((await call('/api/intent/notify-push-test', {})).status, 200)
  assert.deepEqual(pushed.map((item) => [item.endpoint, item.payload.tag]), [['https://push.example/phone', 'test']])

  const [browser] = (await settings()).push.browsers
  assert.equal(browser.browser, 'Chrome · Android')
  assert.equal(browser.thisBrowser, true)
  assert.notEqual(browser.lastSentAt, null)

  assert.equal((await call('/api/intent/notify-browser-remove', { id: browser.id })).status, 200)
  assert.deepEqual((await settings()).push.browsers, [])
  pushed.length = 0
  await childRequest()
  assert.equal(pushed.length, 0)
  assert.equal((await call('/api/intent/notify-push-test', {})).status, 400, 'no browser left to test')
})

test('a member sees the settings and may change none of them', async () => {
  const { call, settings, sent } = await startBff({ role: 'member' })
  assert.equal((await settings()).telegram.chatId, SERVER_GROUP)
  for (const [intent, body] of [['notify-telegram', { enabled: false }], ['notify-telegram-test', {}], ['notify-browser-remove', { id: '1' }]] as const) {
    const refused = await call(`/api/intent/${intent}`, body)
    assert.equal(refused.status, 409, intent)
    assert.match(refused.body.error.title, /Член семьи/)
  }
  assert.equal((await settings()).telegram.enabled, true)
  assert.deepEqual(sent, [])
})

test('channels list the devices with TimeLimit where a parent is chosen, on while the parent stays signed in', async () => {
  const { settings } = await startBff()

  // the parent session device (cAppVersion 0) and the child's tablets are not among them
  assert.deepEqual((await settings()).android, [
    { id: 'devP02', name: 'Pixel', who: 'Родитель', on: true },
    { id: 'devP03', name: 'Tab', who: 'Родитель', on: false }
  ])
})

test('a browser is named by its user agent', () => {
  assert.equal(describeUserAgent(ANDROID_CHROME), 'Chrome · Android')
  assert.equal(describeUserAgent('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 YaBrowser/24.12 Mobile Safari/537.36'), 'Яндекс Браузер · Android')
  assert.equal(describeUserAgent('Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'Firefox · Linux')
  assert.equal(describeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'), 'Safari · iOS')
  assert.equal(describeUserAgent(''), 'браузер не записан')
})

test('a request for a whole category names the category once, in the first line', () => {
  const text = childRequestText({ ...notice, appTitle: '' }, '')
  assert.equal(text, 'Алиса просит всю категорию «Игры»\n«доиграть»\nУстройство: Y700')
})

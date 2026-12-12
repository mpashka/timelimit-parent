import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { TimelimitApi } from '../src/core/api.ts'
import { Bff } from '../src/bff/server.ts'
import { BffStore } from '../src/bff/store.ts'
import type { PushSubscription } from '../src/bff/push.ts'

// @tag:child-request-notify

const SECRET = 'webhook-secret'
const notice = { familyId: 'fam1', requestId: 'req1', childId: 'child1', childName: 'Алиса', deviceName: 'Y700', appTitle: 'Roblox', categoryTitle: 'Игры', word: 'доиграть' }

async function startBff () {
  const fetchImpl = (async (url: string) => {
    if (new URL(url).pathname === '/session/sign-in') return Response.json({ sessionToken: 's:' + 'a'.repeat(32), sessionId: 'sess01', familyId: 'fam1', userId: 'parnt1' })
    return Response.json({})
  }) as typeof fetch
  const pushed: Array<{ endpoint: string, payload: any }> = []
  const gone = new Set<string>()
  const bff = new Bff({
    store: new BffStore(':memory:'),
    api: new TimelimitApi({ serverUrl: 'https://server.test', fetchImpl }),
    push: { publicKey: 'BPublicKey', privateKey: 'private', subject: 'mailto:parent@example.com' },
    pushSend: async (subscription: PushSubscription, payload: string) => {
      if (gone.has(subscription.endpoint)) throw Object.assign(new Error('push service: gone'), { statusCode: 410 })
      pushed.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) })
    },
    childRequestSecret: SECRET
  })
  await bff.listen(0)
  after(() => bff.close())
  const base = `http://127.0.0.1:${(bff.server.address() as { port: number }).port}`
  let cookie = ''
  const call = async (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const setCookie = response.headers.get('set-cookie')
    if (setCookie) cookie = setCookie.split(';')[0]
    return { status: response.status, body: await response.json() as any }
  }
  return { call, pushed, gone }
}

const subscription = (endpoint: string) => ({ endpoint, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } })

test('a child request reaches every subscribed browser of the family only with the right secret, and a gone one is dropped', async () => {
  const { call, pushed, gone } = await startBff()
  assert.equal((await call('/api/push/key')).body.publicKey, 'BPublicKey')
  assert.equal((await call('/api/push/subscribe', 'POST', subscription('https://push.example/a'))).status, 401, 'no parent session, no subscription')

  await call('/api/signin/session', 'POST', { mailAuthToken: 'mail-token' })
  assert.equal((await call('/api/push/subscribe', 'POST', subscription('http://push.example/plain'))).status, 400, 'the BFF posts only to https')
  assert.equal((await call('/api/push/subscribe', 'POST', subscription('https://push.example/a'))).status, 200)
  assert.equal((await call('/api/push/subscribe', 'POST', subscription('https://push.example/b'))).status, 200)

  assert.equal((await call('/internal/child-request', 'POST', notice)).status, 403)
  assert.equal((await call('/internal/child-request', 'POST', notice, { 'X-Child-Request-Secret': 'wrong' })).status, 403)
  assert.deepEqual(pushed, [])

  gone.add('https://push.example/b')
  const answer = await call('/internal/child-request', 'POST', notice, { 'X-Child-Request-Secret': SECRET })
  assert.deepEqual(answer, { status: 200, body: { telegram: 'off', subscriptions: 2, removed: 1 } })
  assert.deepEqual(pushed, [{
    endpoint: 'https://push.example/a',
    payload: { title: 'Алиса просит Roblox', body: 'Категория: Игры\n«доиграть»\nУстройство: Y700', url: '#/requests', tag: 'req1' }
  }])

  pushed.length = 0
  assert.equal((await call('/api/push/subscribe', 'DELETE', { endpoint: 'https://push.example/a' })).status, 200)
  assert.deepEqual((await call('/internal/child-request', 'POST', notice, { 'X-Child-Request-Secret': SECRET })).body, { telegram: 'off', subscriptions: 0, removed: 0 })
  assert.deepEqual(pushed, [])
})

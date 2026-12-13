#!/usr/bin/env node
// @tag:parent-console
// Web console: `build` writes dist/web/; `dev` rebuilds on change and serves it under BASE with
// /api proxied to the BFF (--bff), or to a BFF started here on top of the test fixture (--mock).
import { cpSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { extname, join, normalize } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'
import * as esbuild from 'esbuild'

const root = new URL('..', import.meta.url).pathname
const out = join(root, 'dist/web')
const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    // The browser talks only to the BFF now; 5181 is its port in the development port registry.
    bff: { type: 'string', default: process.env.TIMELIMIT_BFF ?? 'http://127.0.0.1:5181' },
    mock: { type: 'boolean' },
    // Shared registry of development ports; 5173 is taken by another project's vite.
    port: { type: 'string', default: '5180' },
    base: { type: 'string', default: '/console/' },
    // @tag:screen-remarks the remarks receiver of `screen-remarks`; 8186 in the same port registry
    remarks: { type: 'string', default: process.env.REMARKS_SERVER ?? 'http://127.0.0.1:8186' },
    'no-remarks': { type: 'boolean' }
  }
})

const buildOptions = {
  entryPoints: [join(root, 'src/web/main.tsx')],
  bundle: true,
  format: 'esm',
  target: ['safari15', 'chrome100'],
  jsx: 'automatic',
  jsxImportSource: 'preact',
  outfile: join(out, 'app.js'),
  minify: positionals[0] === 'build',
  sourcemap: positionals[0] === 'build' ? false : 'inline',
  legalComments: 'none',
  logLevel: 'info'
}

function copyStatic () {
  mkdirSync(out, { recursive: true })
  cpSync(join(root, 'src/web/static'), out, { recursive: true })
  const config = { ...(process.env.GOOGLE_CLIENT_ID ? { googleClientId: process.env.GOOGLE_CLIENT_ID } : {}) }
  writeFileSync(join(out, 'config.json'), JSON.stringify(config) + '\n')
}

/**
 * @tag:screen-remarks The pencil of remarks is a line in the page served by `dev` only: the receiver
 * writes files on the page's request and therefore listens on the loopback alone. It is added to the
 * copy in dist/web, not to src/web/static/index.html — that very file is what `build` ships.
 * A classic `<script src>` with an absolute address: remarks.js takes the receiver from its own src.
 */
function addRemarks (base) {
  const page = join(out, 'index.html')
  const line = `  <script src="${base.replace(/\/$/, '')}/remarks.js" defer></script>\n`
  writeFileSync(page, readFileSync(page, 'utf8').replace('</head>', line + '</head>'))
}

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' }

/** A 96×96 PNG, a coloured disc: enough for the layout to show a real icon next to the letters. */
function mockIcon ([r, g, b]) {
  const size = 96
  const rows = []
  for (let y = 0; y < size; y++) {
    const row = [0]
    for (let x = 0; x < size; x++) {
      const inside = (x - 47.5) ** 2 + (y - 47.5) ** 2 < 40 ** 2
      row.push(...(inside ? [r, g, b, 255] : [255, 255, 255, 255]))
    }
    rows.push(...row)
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length)
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])))
    return Buffer.concat([length, Buffer.from(type), data, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from(rows))), chunk('IEND', Buffer.alloc(0))]).toString('base64')
}

// @tag:app-icon
const MOCK_ICONS = {
  'com.game': { title: 'Мир блоков', icon: mockIcon([47, 111, 79]) },
  'com.google.android.youtube': { title: 'YouTube', icon: mockIcon([220, 40, 40]) }
}

let mockDeviceTokenAt = 0
let mockFamilyWithoutChild = false

/**
 * What the time screens need to show and the test fixture does not have: a phone off the network, an
 * app in its category on one tablet only (DeviceOverride), a system app without a category that the
 * tablet counts in the category of `.dummy.system_image`, Unsorted with an app waiting, and a long tail.
 */
// @tag:category-time
function mockTimeOnDevices (fixture, kid) {
  fixture.devices.data.find((d) => d.deviceId === 'devC01').name = 'Игровой планшет'
  fixture.devices.data.find((d) => d.deviceId === 'devC02').name = 'Учебный планшет'
  fixture.devices.data.push({ ...fixture.devices.data.find((d) => d.deviceId === 'devC02'), deviceId: 'devC03', name: 'Телефон', model: 'phone' })
  fixture.categoryBase.find((c) => c.categoryId === 'games1').title = 'Игры и развлечения'
  fixture.categoryBase.push({ ...fixture.categoryBase.find((c) => c.categoryId === 'allow1'), categoryId: 'unsort', title: 'Unsorted', version: 'b009', sort: 9 })
  fixture.categoryApp.push({ categoryId: 'unsort', apps: ['com.kiloo.subwaysurf'], version: 'a009' })
  fixture.rules.push({ categoryId: 'unsort', version: 'r009', rules: [] })
  fixture.usedTimes.push({ categoryId: 'unsort', version: 'u009', times: [], sessionDurations: [] })
  fixture.categoryApp.find((c) => c.categoryId === 'allow1').apps.push('.dummy.system_image')
  fixture.categoryApp.find((c) => c.categoryId === 'games1').apps.push('org.school@devC01')
  kid.categoryForNotAssignedApps = 'unsort'
}

/** @tag:child-request-notify Two phones of the parent with TimeLimit for «Настроить каналы»: one keeps the parent signed in, one asks the password. */
function mockParentPhones (fixture) {
  const phone = fixture.devices.data.find((d) => d.deviceId === 'devC02')
  fixture.devices.data.push(
    { ...phone, deviceId: 'devP02', name: 'Pixel 8', model: 'Pixel 8', currentUserId: 'parnt1', isUserKeptSignedIn: true },
    { ...phone, deviceId: 'devP03', name: 'Galaxy Tab', model: 'SM-X200', currentUserId: 'parnt1', isUserKeptSignedIn: false }
  )
}

/** Minutes a day per app on each device of the mock; the tail of small ones is for «Ещё N · показать». */
const MOCK_USAGE = {
  devC01: { 'com.game': 52, 'com.google.android.youtube': 38, 'org.school': 9, 'com.roblox.client': 0, 'com.android.dialer': 0.4 },
  devC02: { 'org.school': 20, 'com.google.android.youtube': 9 },
  devC03: {
    'com.google.android.apps.maps': 24,
    'com.android.dialer': 3,
    ...Object.fromEntries(['calc', 'notes', 'weather', 'camera', 'gallery', 'files', 'clock', 'music', 'books', 'translate', 'keep', 'photos'].map((name, index) => [`com.example.${name}`, 1 + index % 4]))
  }
}
let mockChildMail = null // @tag:family-join-google

function hideChildren (fixture) {
  fixture.users = { version: 'no-child', data: fixture.users.data.filter((u) => u.type !== 'child') }
}

function mockApi (fullStatus, path, body) {
  const fixture = fullStatus()
  const today = Math.floor((Date.now() + 3 * 3600000) / 86400000)
  const shift = today - 20710
  for (const item of fixture.usedTimes) for (const t of item.times) t.day += shift
  for (const base of fixture.categoryBase) if (base.extraTimeDay >= 0) base.extraTimeDay += shift
  fixture.apiLevel = 14
  // @tag:child-request @tag:parent-code
  fixture.users.parentCodeSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  const asked = Date.now() - 6 * 60000
  fixture.users.data.find((u) => u.type === 'child').requests = [{
    id: 'rq0001', packageName: 'com.roblox.client', categoryId: 'games1', deviceId: 'devC01',
    word: 'можно ещё полчасика, мы с Петей строим', createdAt: asked, expiresAt: asked + 30 * 60000
  }, {
    id: 'rq0002', packageName: 'com.robtopx.geometryjump', categoryId: '', deviceId: 'devC01',
    word: '', createdAt: asked + 60000, expiresAt: asked + 31 * 60000
  }]
  // @tag:app-rule @tag:new-app @tag:device-state
  const kid = fixture.users.data.find((u) => u.type === 'child')
  kid.appRules = [{ packageName: 'com.roblox.client', days: 96, limitMinutes: -1, usedDay: 0, usedMs: 0 }]
  kid.newApps = [{ packageName: 'com.robtopx.geometryjump', title: 'Geometry Dash', section: 'game', installedAt: Date.now() - 75 * 60000, deviceId: 'devC01' }]
  fixture.deviceStates = [{ deviceId: 'devC01', seen: Date.now() - 20000, app: 'com.game', appSince: Date.now() - 600000 }, { deviceId: 'devC03', seen: Date.now() - 150 * 60000, app: '', appSince: 0 }]
  mockTimeOnDevices(fixture, kid)
  mockParentPhones(fixture)
  // @tag:lift-limits @tag:app-allowance
  fixture.categoryBase.find((c) => c.categoryId === 'games1').dlu = Date.now() + 40 * 60000
  kid.appAllowances = [{ packageName: 'org.school', until: Date.now() + 50 * 60000 }]
  if (mockChildMail) Object.assign(kid, { childMail: mockChildMail })
  if (mockChildMail) fixture.users.version = `mail-${mockChildMail}`
  if (mockFamilyWithoutChild) hideChildren(fixture)
  // @tag:adult-role
  fixture.users.data.find((u) => u.id === 'parnt1').adultRole = process.env.TIMELIMIT_MOCK_ROLE ?? 'admin'
  switch (path) {
    case '/parent/list-parent-invitations': return { invitations: [{ mail: 'grandma@example.com', createdAt: Date.now(), role: 'member' }] }
    case '/auth/send-mail-login-code-v2': return { mailLoginToken: 'mock' }
    case '/auth/sign-in-by-mail-code':
      if (body.receivedCode === '000') return [403, 'wrong code']
      return { mailAuthToken: body.receivedCode === 'new' ? 'mock-new' : 'mock' }
    case '/parent/get-status-by-mail-address':
      return { status: body.mailAuthToken === 'mock-new' ? 'without family' : 'with family', mail: 'parent@example.com', canCreateFamily: true, alwaysPro: true }
    case '/session/create-family':
      console.log('create-family', body.parentName, body.parentPassword.hash.slice(0, 7), body.timeZone)
      mockFamilyWithoutChild = true
      return { sessionToken: 's:' + 'm'.repeat(32), sessionId: 'sess01', familyId: 'fam1', userId: 'parnt1' }
    case '/parent/sign-in-into-family':
      mockFamilyWithoutChild = false
      return { deviceAuthToken: 'mock-token', ownDeviceId: 'devP01', data: fixture }
    case '/session/sign-in':
      return { sessionToken: 's:' + 'm'.repeat(32), sessionId: 'sess01', familyId: 'fam1', userId: 'parnt1' }
    case '/session/revoke':
      return { ok: true }
    case '/parent/create-add-device-token':
      mockDeviceTokenAt = Date.now()
      return { token: 'apple river stone cloud seven', deviceId: 'devNew1' }
    case '/sync/pull-status': {
      const joined = mockDeviceTokenAt > 0 && Date.now() - mockDeviceTokenAt > 15000
      if (joined) fixture.devices.data.push({ ...fixture.devices.data[0], deviceId: 'devNew1', name: 'Планшет', model: 'mock tablet', currentUserId: '' })
      if (body.status.users !== fixture.users.version) return fixture
      return { apiLevel: fixture.apiLevel, fullVersion: 1, deviceStates: fixture.deviceStates, ...(joined ? { devices: { ...fixture.devices, version: `joined-${mockDeviceTokenAt}` } } : {}) }
    }
    case '/parent/get-app-usage': {
      const items = []
      for (let day = body.fromDay; day <= body.toDay; day++) {
        for (const [deviceId, list] of Object.entries(MOCK_USAGE)) {
          for (const [packageName, minutes] of Object.entries(list)) {
            const ms = Math.round(minutes * (0.6 + ((day * 7 + packageName.length) % 9) / 10) * 60000)
            if (ms > 0) items.push({ deviceId, day, packageName, ms })
          }
        }
      }
      return { items }
    }
    case '/parent/get-app-icons':
      return { items: body.packageNames.filter((name) => MOCK_ICONS[name]).map((packageName) => ({ packageName, ...MOCK_ICONS[packageName] })) }
    // @tag:family-join-google
    case '/parent/set-child-mail':
      if (body.mail === 'taken@example.com') return [409, '<pre>mail is already linked to another child</pre>']
      mockChildMail = body.mail
      return { ok: true }
    case '/auth/join-preview':
      if (body.idToken === 'unlinked') return [404, '<pre>mail is not linked to any child</pre>']
      return { familyName: 'Мухатаевы', childName: kid.name }
    case '/auth/join':
      return { ok: true }
    case '/sync/push-actions':
      for (const item of body.actions) console.log('push', item.sequenceNumber, item.encodedAction)
      if (body.actions.some((item) => JSON.parse(item.encodedAction).type === 'ADD_USER')) mockFamilyWithoutChild = false
      return { shouldDoFullSync: false }
    default: return [404, 'unknown mock endpoint']
  }
}

/**
 * The mock runs the real BFF against the test fixture: views, intents and events then behave as in
 * production, and only the sync server is made up. Built with esbuild because node does not run
 * TypeScript sources on its own.
 */
async function startMockBff () {
  const file = join(root, 'build/dev-bff.mjs')
  await esbuild.build({
    stdin: {
      contents: "export { Bff } from './src/bff/server.ts'\nexport { BffStore } from './src/bff/store.ts'\nexport { TimelimitApi } from './src/core/api.ts'\nexport { fullStatus } from './test/fixtures/full-status.ts'\n",
      resolveDir: root,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outfile: file,
    logLevel: 'warning'
  })
  const { Bff, BffStore, TimelimitApi, fullStatus } = await import(pathToFileURL(file))
  const fetchImpl = async (url, init) => {
    const result = mockApi(fullStatus, new URL(url).pathname, init?.body ? JSON.parse(init.body) : {})
    const [status, payload] = Array.isArray(result) ? result : [200, result]
    return status === 200 ? Response.json(payload) : new Response(payload, { status })
  }
  // @tag:child-request-notify throwaway VAPID keys, so the push switch shows; nothing is pushed in the mock
  const { generateVAPIDKeys } = await import('web-push')
  const store = new BffStore(':memory:')
  mockPushBrowsers(store)
  const bff = new Bff({
    store,
    api: new TimelimitApi({ serverUrl: 'https://mock.invalid', fetchImpl }),
    push: { ...generateVAPIDKeys(), subject: 'mailto:mock@example.invalid' },
    telegram: { botToken: 'mock', defaultChatId: '-1001234567890', consoleUrl: '', fetch: mockTelegram }
  })
  await bff.listen(0)
  return `http://127.0.0.1:${bff.server.address().port}`
}

/** @tag:child-request-notify Telegram as the mock's bot sees it: one group it is in; a message is only printed. */
async function mockTelegram (url, init) {
  const method = new URL(url).pathname.split('/').pop()
  const body = JSON.parse(init.body)
  if (method === 'getMe') return Response.json({ ok: true, result: { username: 'mock_family_bot' } })
  if (String(body.chat_id) !== '-1001234567890') return Response.json({ ok: false, description: 'Bad Request: chat not found' }, { status: 400 })
  if (method === 'getChat') return Response.json({ ok: true, result: { id: -1001234567890, title: 'Родители Миши', type: 'supergroup' } })
  console.log('telegram', method, body.text)
  return Response.json({ ok: true, result: {} })
}

/** @tag:child-request-notify Two browsers of the second parent, so the list on «Уведомления» is not empty; pushes to them fail in the mock. */
function mockPushBrowsers (store) {
  const session = store.createSession({ sessionToken: 'mock-other', sessionId: 'sess02', familyId: 'fam1', userId: 'parnt1' })
  const browsers = [
    ['https://fcm.googleapis.com/fcm/send/mock-phone', 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 YaBrowser/24.12 Mobile Safari/537.36'],
    ['https://updates.push.services.mozilla.com/wpush/v2/mock-laptop', 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0']
  ]
  for (const [endpoint, userAgent] of browsers) store.savePushSubscription(session, { endpoint, keys: { p256dh: 'mock', auth: 'mock' } }, userAgent)
  store.savePushSent(browsers[0][0], Date.now() - 3 * 60 * 60 * 1000)
}

function proxy (req, res, target) {
  const upstream = new URL(req.url, target)
  const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest
  const call = send(upstream, { method: req.method, headers: { ...req.headers, host: upstream.host } }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.headers)
    answer.pipe(res)
  })
  call.on('error', (ex) => { res.writeHead(502); res.end(`proxy to ${target} failed: ${ex.message}`) })
  req.pipe(call)
}

async function serve () {
  const context = await esbuild.context(buildOptions)
  copyStatic()
  if (!options['no-remarks']) addRemarks(options.remarks)
  await context.watch()
  const base = options.base
  const api = options.mock ? await startMockBff() : options.bff
  createServer((req, res) => {
    const path = new URL(req.url, 'http://local').pathname
    if (path === '/' || path === base.slice(0, -1)) { res.writeHead(302, { location: base }); res.end(); return }
    if (path.startsWith(base)) {
      const file = normalize(join(out, path.slice(base.length) || 'index.html'))
      if (!file.startsWith(out) || !existsSync(file)) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' })
      res.end(readFileSync(file))
      return
    }
    proxy(req, res, api)
  }).on('error', (ex) => {
    // Never fall back to a neighbouring port: a phone forwarding this one would silently reach the other server.
    const why = ex.code === 'EADDRINUSE'
      ? `port ${options.port} is already taken — stop whatever listens on it (ss -ltnp | grep :${options.port}), or pass --port with a number free in the development port registry`
      : ex.message
    console.error(`cannot serve the web console: ${why}`)
    process.exit(1)
  }).listen(Number(options.port), '127.0.0.1', () => {
    console.log(`web console: http://127.0.0.1:${options.port}${base} — /api ${options.mock ? `answered by a BFF on the test fixture (${api})` : `proxied to ${api}`}`)
    console.log(options['no-remarks'] ? 'the pencil of remarks is off' : `the pencil of remarks talks to ${options.remarks} — start the receiver, or pass --no-remarks`)
  })
}

if (positionals[0] === 'build') {
  copyStatic()
  await esbuild.build(buildOptions)
} else if (positionals[0] === 'dev') {
  await serve()
} else {
  console.error('usage: node scripts/web.mjs build | dev [--bff URL | --mock] [--port 5180] [--base /console/] [--remarks http://127.0.0.1:8186 | --no-remarks]')
  process.exitCode = 1
}

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { TimelimitApi, TOKEN_LIFETIME_MS } from '../core/api.ts'
import { ParentConsoleError } from '../core/errors.ts'
import { hashParentPassword, PARENT_PASSWORD_MIN_LENGTH } from '../core/password.ts'
import { type FamilyState, parents, toClientStatus } from '../core/state.ts'
import { type AdultRole, isAdultRole, roleAllows, roleOf, ROLE_TITLES } from '../shared/adult-role.ts'
import { SyncClient } from '../core/session.ts'
import { describeFailure, RefusedError, SessionGoneError } from './failures.ts'
import type { Schedules } from '../core/schedule-profiles.ts'
import { BadRequestError, buildIntent } from './intents.ts'
import { type BffStore, type NotifySettings, type StoredSession } from './store.ts'
import { usageDays } from '../core/apps.ts'
import { findChild } from '../core/overview.ts'
import { buildView, needsAppUsage, needsInvitations, needsLabels, needsLaunchable, needsNotify, type NotifyContext, usageDaysOf, type ViewContext, visiblePackages } from './views.ts'
import { type AppLabel, mergeAppLabels } from '../core/apps.ts'
import { APP_ICONS_API_LEVEL, LAUNCHABLE_APPS_API_LEVEL } from '../core/protocol.ts'
import { iconPath, PlayCatalog } from './app-labels.ts'
import { type ChildRequestNotice, childRequestPayload, type PushConfig, type PushSend, sameSecret, TEST_PAYLOAD, webPushSend } from './push.ts'
import { childRequestText, isChatId, TelegramBot, type TelegramConfig, TelegramError } from './telegram.ts'

// @tag:parent-console

export interface BffOptions {
  store: BffStore
  api: TimelimitApi
  basePath?: string
  /** How often the family state is re-pulled, in ms; see docs/implementation/web-admin.md. */
  pollMs?: number
  /** Tightened interval used while an add-device code is outstanding. */
  fastPollMs?: number
  now?: () => number
  /** Where Google Play is asked from; without it Play is not asked at all (tests, the mock). */
  playFetch?: typeof fetch
  /** VAPID keys; without them Web Push is off and `push/key` answers `publicKey: null`. @tag:child-request-notify */
  push?: PushConfig
  /** How a push reaches a browser; tests replace it, by default the `web-push` package. */
  pushSend?: PushSend
  /** The secret the sync server sends with a new child request; without it `/internal/child-request` is 404. */
  childRequestSecret?: string
  /** The bot for the parents' Telegram group; without it Telegram is off. @tag:child-request-notify */
  telegram?: TelegramConfig
}

const COOKIE_NAME = 'tlp.session'
const CHILD_REQUEST_PATH = '/internal/child-request'
const CHILD_REQUEST_SECRET_HEADER = 'x-child-request-secret'
const DEFAULT_POLL_MS = 30_000
const DEFAULT_FAST_POLL_MS = 5_000
const EVENT_HEARTBEAT_MS = 30_000

interface Watcher {
  cookieId: string
  response: ServerResponse
}

/**
 * The back end for the web console: the browser gets views and intents, the sync protocol stays
 * here. Notifications go out as Server-Sent Events — one payload-free "changed", after which the
 * browser re-requests the open view.
 */
export class Bff {
  private readonly store: BffStore
  private readonly api: TimelimitApi
  private readonly basePath: string
  private readonly pollMs: number
  private readonly fastPollMs: number
  private readonly now: () => number
  private readonly watchers = new Set<Watcher>()
  private readonly lastKnown = new Map<string, { state: FamilyState, at: number, failedSince?: number }>()
  private readonly work = new Map<string, Promise<unknown>>()
  private fastUntil = 0
  private timer: NodeJS.Timeout | undefined
  private readonly play: PlayCatalog | undefined
  private readonly push: PushConfig | undefined
  private readonly pushSend: PushSend | undefined
  private readonly childRequestSecret: string | undefined
  private readonly telegram: TelegramBot | undefined
  /** Group titles and the bot's name: asked of Telegram at most every few minutes, not on every open of the screen. */
  private readonly telegramNames = new Map<string, { name: string, at: number }>()
  readonly server: Server

  constructor ({ store, api, basePath = '/api', pollMs = DEFAULT_POLL_MS, fastPollMs = DEFAULT_FAST_POLL_MS, now = Date.now, playFetch, push, pushSend, childRequestSecret, telegram }: BffOptions) {
    this.store = store
    this.api = api
    this.basePath = basePath.replace(/\/+$/, '')
    this.pollMs = pollMs
    this.fastPollMs = fastPollMs
    this.now = now
    this.play = playFetch && new PlayCatalog({ store, fetchImpl: playFetch, now, onFound: () => this.notifyAll() })
    this.push = push
    this.pushSend = push && (pushSend ?? webPushSend(push))
    this.childRequestSecret = childRequestSecret || undefined
    this.telegram = telegram && new TelegramBot(telegram)
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error) => this.fail(response, error))
    })
  }

  listen (port: number, host = '127.0.0.1'): Promise<void> {
    return new Promise((resolve, reject) => {
      // A taken port stops the start: sharing one silently sends a phone on `adb reverse` to the
      // wrong server, and the fault then looks like a defect of the app — see the dev-ports rule.
      this.server.once('error', (error: NodeJS.ErrnoException) => {
        reject(error.code === 'EADDRINUSE'
          ? new ParentConsoleError(
            `${host}:${port} is already taken`,
            'another BFF or dev server holds the port: find it with `ss -ltnp` and stop it, or set TIMELIMIT_BFF_PORT'
          )
          : error)
      })
      this.server.listen(port, host, () => {
        this.timer = setInterval(() => { void this.pollAll() }, this.fastPollMs)
        this.timer.unref()
        resolve()
      })
    })
  }

  async close (): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    for (const watcher of this.watchers) watcher.response.end()
    this.watchers.clear()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  private async handle (request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://bff.local')
    // @tag:child-request-notify outside basePath: nginx forwards only /api/, the sync server calls the port directly
    if (url.pathname === CHILD_REQUEST_PATH) return this.handleChildRequest(request, response)
    if (!url.pathname.startsWith(this.basePath + '/')) {
      return this.fail(response, new ParentConsoleError(`no such path: ${url.pathname}`, `the BFF serves ${this.basePath}/`))
    }
    const path = url.pathname.slice(this.basePath.length + 1)

    if (path.startsWith('signin/')) return this.handleSignIn(path.slice('signin/'.length), request, response)
    if (path.startsWith('join/')) return this.handleJoin(path.slice('join/'.length), request, response)
    if (path === 'capabilities') return send(response, 200, await this.api.capabilities({ googleSignIn: false })) // @tag:family-join-link
    if (path === 'signout') return this.handleSignOut(request, response)
    if (path === 'events') return this.handleEvents(request, response)
    if (path.startsWith('view/')) return this.handleView(path.slice('view/'.length), url, request, response)
    if (path.startsWith('intent/')) return this.handleIntent(path.slice('intent/'.length), url, request, response)
    if (path === 'device/add-token') return this.handleAddDeviceToken(request, response)
    if (path.startsWith('icon/')) return this.handleIcon(decodeURIComponent(path.slice('icon/'.length)), request, response)
    if (path === 'push/key') return send(response, 200, { publicKey: this.push?.publicKey ?? null }) // @tag:child-request-notify
    if (path === 'push/subscribe') return this.handlePushSubscribe(request, response)

    this.fail(response, new ParentConsoleError(`no such endpoint: ${path}`, 'known: signin/*, join/*, capabilities, signout, events, view/*, intent/*, device/add-token, icon/<package>, push/key, push/subscribe'))
  }

  // --- вход -------------------------------------------------------------------------------

  private async handleSignIn (step: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request)
    if (step === 'mail-code') {
      const mailLoginToken = await this.api.sendMailLoginCode({ mail: requireString(body, 'mail'), locale: requireString(body, 'locale') })
      return send(response, 200, { mailLoginToken })
    }
    if (step === 'mail-status') {
      return send(response, 200, await this.api.getStatusByMailAuthToken({ mailAuthToken: requireString(body, 'mailAuthToken') }))
    }
    if (step === 'by-mail-code') {
      const mailAuthToken = await this.api.signInByMailCode({
        mailLoginToken: requireString(body, 'mailLoginToken'),
        receivedCode: requireString(body, 'receivedCode')
      })
      return send(response, 200, { mailAuthToken })
    }
    if (step === 'by-google') {
      const idToken = requireString(body, 'idToken')
      const mailAuthToken = await this.api.signInByGoogle({ idToken, locale: requireString(body, 'locale') })
      return send(response, 200, { mailAuthToken, givenName: givenNameOf(idToken) })
    }
    if (step === 'create-family') {
      const password = requireString(body, 'password')
      if (password.length < PARENT_PASSWORD_MIN_LENGTH) {
        throw new BadRequestError(`the parent password must have at least ${PARENT_PASSWORD_MIN_LENGTH} characters`)
      }
      const stored = this.store.createSession(await this.api.createFamilyWithSession({
        mailAuthToken: requireString(body, 'mailAuthToken'),
        password: await hashParentPassword(password),
        parentName: requireString(body, 'parentName'),
        timeZone: requireString(body, 'timeZone')
      }))
      response.setHeader('Set-Cookie', cookie(COOKIE_NAME, stored.cookieId))
      return send(response, 200, { userId: stored.userId, familyId: stored.familyId })
    }
    // @tag:parent-invitation
    if (step === 'accept-invitation') {
      const password = typeof body.password === 'string' && body.password !== '' ? body.password : null
      if (password !== null && password.length < PARENT_PASSWORD_MIN_LENGTH) {
        throw new BadRequestError(`the parent password must have at least ${PARENT_PASSWORD_MIN_LENGTH} characters, or none at all`)
      }
      const accepted = await this.api.acceptInvitation({
        mailAuthToken: requireString(body, 'mailAuthToken'),
        parentName: requireString(body, 'parentName'),
        timeZone: requireString(body, 'timeZone'),
        password: password === null ? null : await hashParentPassword(password)
      })
      // @tag:family-join-link
      if ('awaitingConfirmation' in accepted) return send(response, 200, accepted)
      const stored = this.store.createSession(accepted)
      response.setHeader('Set-Cookie', cookie(COOKIE_NAME, stored.cookieId))
      return send(response, 200, { userId: stored.userId, familyId: stored.familyId })
    }
    if (step === 'decline-invitation') {
      await this.api.declineInvitation({ mailAuthToken: requireString(body, 'mailAuthToken') })
      return send(response, 200, { ok: true })
    }
    if (step === 'session') {
      const result = await this.api.signInSession({ mailAuthToken: requireString(body, 'mailAuthToken') })
      const stored = this.store.createSession(result)
      response.setHeader('Set-Cookie', cookie(COOKIE_NAME, stored.cookieId))
      return send(response, 200, { userId: stored.userId, familyId: stored.familyId })
    }
    this.fail(response, new BadRequestError(`no such sign-in step: ${step}`))
  }

  /**
   * The child's tablet opens this in a browser: no parent session here, the Google ID token of the
   * child is the only credential, and the sync server checks it.
   */
  // @tag:family-join-google
  private async handleJoin (step: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request)
    if (step === 'preview') return send(response, 200, await this.api.joinPreview({ idToken: requireString(body, 'idToken') }))
    if (step === 'confirm') {
      const { confirmCode } = await this.api.join({ idToken: requireString(body, 'idToken'), registerToken: requireString(body, 'registerToken') })
      return send(response, 200, confirmCode === undefined ? { ok: true } : { ok: true, confirmCode }) // @tag:family-join-link
    }
    this.fail(response, new BadRequestError(`no such join step: ${step}`))
  }

  private async handleSignOut (request: IncomingMessage, response: ServerResponse): Promise<void> {
    const session = this.sessionOf(request)
    if (session) {
      try {
        await this.api.revokeSession({ sessionToken: session.sessionToken })
      } finally {
        this.store.deleteSession(session.cookieId)
        this.lastKnown.delete(session.cookieId)
      }
    }
    response.setHeader('Set-Cookie', cookie(COOKIE_NAME, '', 0))
    send(response, 200, { ok: true })
  }

  // --- виды и намерения -------------------------------------------------------------------

  private async handleView (name: string, url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const session = this.requireSession(request)
    const { state, staleSince } = await this.stateOf(session)
    const context = this.viewContext(session, state, url, request)
    if (needsAppUsage(name)) context.appUsage = await this.appUsageOf(session, context, name)
    if (needsLaunchable(name)) context.launchable = await this.launchableOf(session, context)
    if (needsLabels(name)) context.labels = await this.labelsOf(session, context, name)
    if (needsInvitations(name)) context.invitations = await this.invitationsOf(session)
    if (needsNotify(name)) context.notify = await this.notifyOf(session)
    const data = buildView(name, context)
    send(response, 200, staleSince === undefined ? { data } : { data, staleSince })
  }

  /**
   * What the parent pressed, kept for days. Only the fields below go in: a body also carries mail
   * addresses and `mailAuthToken`, and a journal is no place for either.
   */
  // @tag:intent-log
  private noteIntent (session: StoredSession, name: string, body: Record<string, unknown>, outcome: string): void {
    const shown = ['child', 'category', 'package', 'device', 'minutes', 'until', 'days', 'off', 'blocked', 'assigned']
      .filter((key) => body[key] !== undefined)
      .map((key) => `${key}=${String(body[key])}`)
      .join(' ')
    const details = shown === '' ? '-' : shown
    console.log(`intent ${name} ${details} → ${outcome}`)
    this.store.logIntent({ at: this.now(), familyId: session.familyId, userId: session.userId, intent: name, details, outcome })
  }

  private async handleIntent (name: string, url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const session = this.requireSession(request)
    const body = await readJson(request)
    const result = await this.serial(session.cookieId, async () => {
      const client = this.clientFor(session)
      const state = await client.sync()
      assertRoleAllows(state, session.userId, name, body)
      // @tag:parent-invitation @tag:adult-role
      // состав семьи — не действия синхронизации, а отдельные ручки сервера
      if (name === 'invite-parent') await client.inviteParent(requireString(body, 'mail'), optionalRole(body) ?? 'manager', body.confirmByCode === true)
      if (name === 'revoke-invitation') await client.revokeParentInvitation(requireString(body, 'mail'))
      if (name === 'adult-role') await client.setAdultRole(requireString(body, 'user'), optionalRole(body) ?? badRole())
      if (name === 'adult-remove') await client.removeAdult(requireString(body, 'user'))
      if (name === 'child-mail') await client.setChildMail(requireString(body, 'child'), optionalMail(body), body.confirmByCode === true) // @tag:family-join-google
      // @tag:family-join-link
      if (name === 'invitation-confirm') await client.confirmParentInvitation(requireString(body, 'mail'), requireString(body, 'code'))
      if (name === 'device-join-confirm') await client.confirmDeviceJoin(requireString(body, 'code'))
      if (name === 'invitation-mail') await client.sendInvitationMail(requireString(body, 'mail'), invitationLink(request, requireString(body, 'mail')))
      if (name === 'family-leave') await client.leaveFamily()
      if (name === 'family-delete') {
        if (requireString(body, 'word').trim().toLowerCase() !== DELETE_FAMILY_WORD) throw new BadRequestError(`the confirmation word must be «${DELETE_FAMILY_WORD}»`, `type «${DELETE_FAMILY_WORD}» to delete the family`)
        await client.deleteFamily(requireString(body, 'mailAuthToken'))
      }
      if (NOTIFY_INTENTS.includes(name)) {
        await this.notifyIntent(session, name, body)
        return state
      }
      if (SIGNING_OUT_INTENTS.includes(name)) return null
      if (FAMILY_INTENTS.includes(name)) return client.sync()
      const { actions, schedules } = buildIntent(name, { state, now: this.now(), schedulesOf: this.schedulesOf(session) }, body)
      const pushed = await client.push(actions)
      this.noteIntent(session, name, body, actions.length === 0 ? 'nothing to send' : actions.map((action) => action.type).join(', '))
      // @tag:schedule-profile kept only once the server has the rules they describe
      if (schedules) this.store.saveSchedules(session.familyId, schedules.childId, schedules.schedules)
      this.remember(session.cookieId, pushed.state)
      return pushed.state
    }).catch((error: unknown) => {
      this.noteIntent(session, name, body, `failed: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    })
    if (result === null) {
      this.store.deleteSession(session.cookieId)
      this.lastKnown.delete(session.cookieId)
      response.setHeader('Set-Cookie', cookie(COOKIE_NAME, '', 0))
      return send(response, 200, { signedOut: true })
    }
    this.notify(session.cookieId)
    const view = typeof body.view === 'string' ? body.view : undefined
    if (!view) return send(response, 200, { ok: true })
    const context = this.viewContext(session, result, url, request)
    if (typeof body.child === 'string') context.childId = body.child
    if (needsAppUsage(view)) context.appUsage = await this.appUsageOf(session, context, view)
    if (needsLaunchable(view)) context.launchable = await this.launchableOf(session, context)
    if (needsLabels(view)) context.labels = await this.labelsOf(session, context, view)
    if (needsInvitations(view)) context.invitations = await this.invitationsOf(session)
    if (needsNotify(view)) context.notify = await this.notifyOf(session)
    send(response, 200, { data: buildView(view, context) })
  }

  /**
   * Time per app is not in the sync status, so it is asked for per view. A server without it does
   * not break the screen: the view says why the column is empty.
   */
  // @tag:app-usage
  private async appUsageOf (session: StoredSession, context: ViewContext, view: string): Promise<ViewContext['appUsage']> {
    const childId = findChild(context.state, context.childId).id
    const { fromDay, toDay } = usageDays(context.state, childId, context.now, usageDaysOf(view))
    try {
      return { items: await this.clientFor(session).appUsage(childId, fromDay, toDay) }
    } catch (error) {
      const { failure } = describeFailure(error)
      return { problem: failure.hint ? `${failure.title} — ${failure.hint}` : failure.title }
    }
  }

  /** Without it nothing is marked service, and the list says why instead of hiding apps on a guess. */
  // @tag:app-service
  private async launchableOf (session: StoredSession, context: ViewContext): Promise<ViewContext['launchable']> {
    if (context.state.apiLevel < LAUNCHABLE_APPS_API_LEVEL) {
      return { problem: `сервер синхронизации старее apiLevel ${LAUNCHABLE_APPS_API_LEVEL} (у него ${context.state.apiLevel}) — обновите его` }
    }
    try {
      return { items: await this.clientFor(session).launchableApps() }
    } catch (error) {
      const { failure } = describeFailure(error)
      return { problem: failure.hint ? `${failure.title} — ${failure.hint}` : failure.title }
    }
  }

  /**
   * Names and icons of the apps the view may show: Google Play from the cache (and a background
   * lookup of what is missing or old), the tablets' ones from the cache, asking the sync server only
   * for packages it has not given yet. Icons are cosmetic — without them the screen shows letters,
   * so a failure here is logged rather than put on the screen.
   */
  // @tag:app-icon
  private async labelsOf (session: StoredSession, context: ViewContext, view: string): Promise<ViewContext['labels']> {
    const packages = visiblePackages(context, view)
    const missing = packages.filter((packageName) => this.store.findTabletApp(session.familyId, packageName) === undefined)
    if (missing.length > 0 && context.state.apiLevel >= APP_ICONS_API_LEVEL) {
      try {
        for (const item of await this.clientFor(session).appIcons(missing)) {
          this.store.saveTabletApp(session.familyId, item.packageName, item.title, Buffer.from(item.icon, 'base64'))
        }
      } catch (error) {
        const { failure } = describeFailure(error)
        console.warn(`app icons of family ${session.familyId}: ${failure.title}${failure.hint ? ` — ${failure.hint}` : ''}`)
      }
    }
    this.play?.request(packages)
    const play = new Map<string, AppLabel>()
    const tablet = new Map<string, AppLabel>()
    for (const packageName of packages) {
      const fromPlay = this.play?.label(packageName)
      if (fromPlay) play.set(packageName, fromPlay)
      const fromTablet = this.store.findTabletApp(session.familyId, packageName)
      if (fromTablet) tablet.set(packageName, { title: fromTablet.title, icon: iconPath(packageName, fromTablet.iconVersion) })
    }
    return mergeAppLabels(play, tablet)
  }

  /** The bytes of an app icon; the address carries its version, so the browser keeps it for a year. */
  // @tag:app-icon
  private handleIcon (packageName: string, request: IncomingMessage, response: ServerResponse): void {
    const session = this.requireSession(request)
    const icon = this.store.findIcon(session.familyId, packageName)
    if (!icon) {
      // an <img> reads no JSON failure; the page falls back to the letter on any error
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end(`no icon for ${packageName}: neither Google Play nor a tablet has given one`)
      return
    }
    response.writeHead(200, { 'Content-Type': icon.type, 'Content-Length': icon.bytes.byteLength, 'Cache-Control': 'private, max-age=31536000, immutable' })
    response.end(icon.bytes)
  }

  private viewContext (session: StoredSession, state: FamilyState, url: URL, request: IncomingMessage): ViewContext {
    return {
      state,
      now: this.now(),
      childId: url.searchParams.get('child') ?? undefined,
      serverUrl: publicUrl(request) ?? this.api.serverUrl,
      signedInUserId: session.userId,
      schedulesOf: this.schedulesOf(session)
    }
  }

  // @tag:schedule-profile
  private schedulesOf (session: StoredSession): (childId: string) => Schedules | undefined {
    return (childId) => this.store.findSchedules(session.familyId, childId)
  }

  // --- оповещения -------------------------------------------------------------------------

  private handleEvents (request: IncomingMessage, response: ServerResponse): void {
    const session = this.requireSession(request)
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    })
    response.write(': connected\n\n')
    const watcher: Watcher = { cookieId: session.cookieId, response }
    this.watchers.add(watcher)
    // nginx cuts a stream that says nothing for proxy_read_timeout (300 s here). EventSource would
    // reconnect, but then every quiet five minutes costs a reconnect for nothing.
    const beat = setInterval(() => response.write(': beat\n\n'), EVENT_HEARTBEAT_MS)
    beat.unref()
    request.on('close', () => {
      clearInterval(beat)
      this.watchers.delete(watcher)
    })
  }

  private notifyAll (): void {
    for (const watcher of this.watchers) watcher.response.write('event: changed\ndata: {}\n\n')
  }

  private notify (cookieId: string): void {
    for (const watcher of this.watchers) {
      if (watcher.cookieId === cookieId) watcher.response.write('event: changed\ndata: {}\n\n')
    }
  }

  // --- Web Push о просьбах ребёнка --------------------------------------------------------

  /** POST stores this browser's subscription for the signed-in parent, DELETE forgets it. */
  // @tag:child-request-notify
  private async handlePushSubscribe (request: IncomingMessage, response: ServerResponse): Promise<void> {
    const session = this.requireSession(request)
    const body = await readJson(request)
    const endpoint = requireString(body, 'endpoint')
    if (request.method === 'DELETE') {
      this.store.deletePushSubscription(session.familyId, endpoint)
      return send(response, 200, { ok: true })
    }
    if (!this.push) throw new BadRequestError('Web Push is off on this BFF', 'set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT')
    // the BFF posts to this address later, so only a push service over https is taken
    if (!URL.canParse(endpoint) || new URL(endpoint).protocol !== 'https:') throw new BadRequestError('endpoint must be an https URL')
    const keys = body.keys as Record<string, unknown> | undefined
    if (typeof keys !== 'object' || keys === null) throw new BadRequestError('keys must be an object with p256dh and auth')
    this.store.savePushSubscription(session, { endpoint, keys: { p256dh: requireString(keys, 'p256dh'), auth: requireString(keys, 'auth') } }, request.headers['user-agent'] ?? '')
    send(response, 200, { ok: true })
  }

  /**
   * The sync server tells about a new child request (its CHILD_REQUEST_WEBHOOK_URL); it goes to the
   * family's Telegram group, if on, and to every browser of the family that asked for it.
   */
  // @tag:child-request-notify
  private async handleChildRequest (request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.childRequestSecret) return send(response, 404, { error: { kind: 'not-supported', title: `${CHILD_REQUEST_PATH} is off: CHILD_REQUEST_WEBHOOK_SECRET is not set`, signInAgain: false } })
    const given = request.headers[CHILD_REQUEST_SECRET_HEADER]
    if (request.method !== 'POST' || typeof given !== 'string' || !sameSecret(given, this.childRequestSecret)) {
      return send(response, 403, { error: { kind: 'sync-rejected', title: 'wrong child request secret', signInAgain: false } })
    }
    const body = await readJson(request)
    const notice: ChildRequestNotice = {
      familyId: requireString(body, 'familyId'),
      requestId: requireString(body, 'requestId'),
      childName: requireString(body, 'childName'),
      deviceName: requireString(body, 'deviceName'),
      appTitle: typeof body.appTitle === 'string' ? body.appTitle : '',
      categoryTitle: typeof body.categoryTitle === 'string' ? body.categoryTitle : '',
      word: typeof body.word === 'string' ? body.word : ''
    }
    if (notice.appTitle === '' && notice.categoryTitle === '') throw new BadRequestError('appTitle and categoryTitle are both empty')
    const [telegram, pushed] = await Promise.all([
      this.telegramChildRequest(notice),
      this.pushToFamily(notice.familyId, JSON.stringify(childRequestPayload(notice)))
    ])
    console.log(`child request ${notice.requestId}: ${pushResult(pushed)}`)
    send(response, 200, { telegram, subscriptions: pushed.subscriptions, removed: pushed.removed })
  }

  // @tag:child-request-notify
  private async telegramChildRequest (notice: ChildRequestNotice): Promise<'sent' | 'off' | 'failed'> {
    const settings = this.notifySettingsOf(notice.familyId)
    if (!this.telegram || !settings.telegramEnabled || !settings.telegramChatId) return 'off'
    try {
      await this.telegram.send(settings.telegramChatId, childRequestText(notice, this.telegram.consoleUrl))
      console.log(`sent Telegram notice about child request ${notice.requestId}`)
      return 'sent'
    } catch (error) {
      console.warn(`failure while sending Telegram notice about child request ${notice.requestId}: ${messageOf(error)}`)
      return 'failed'
    }
  }

  /** Every browser of the family gets the payload; one the push service calls gone (404, 410) is dropped. */
  // @tag:child-request-notify
  private async pushToFamily (familyId: string, payload: string): Promise<PushResult> {
    const subscriptions = this.pushSend ? this.store.listPushSubscriptions(familyId) : []
    const result: PushResult = { subscriptions: subscriptions.length, sent: 0, removed: 0, failed: [] }
    await Promise.all(subscriptions.map(async (subscription) => {
      try {
        await this.pushSend!(subscription, payload)
        this.store.savePushSent(subscription.endpoint, this.now())
        result.sent++
      } catch (error) {
        const statusCode = (error as { statusCode?: unknown }).statusCode
        const host = new URL(subscription.endpoint).host
        if (statusCode === 404 || statusCode === 410) {
          this.store.deletePushSubscription(familyId, subscription.endpoint)
          result.removed++
        } else {
          result.failed.push(`${host} ${String(statusCode ?? 'no answer')}`)
          console.warn(`web push to ${host} for family ${familyId}: ${messageOf(error)}`)
        }
      }
    }))
    return result
  }

  // --- экран «Уведомления» ----------------------------------------------------------------

  /** A family that never saved its settings gets the server's group (TELEGRAM_CHAT_ID), on when there is one. */
  // @tag:child-request-notify
  private notifySettingsOf (familyId: string): NotifySettings {
    const chatId = this.telegram?.defaultChatId ?? ''
    return this.store.findNotifySettings(familyId) ?? { telegramEnabled: chatId !== '', telegramChatId: chatId }
  }

  // @tag:child-request-notify
  private async notifyOf (session: StoredSession): Promise<NotifyContext> {
    return {
      telegram: await this.telegramOf(session.familyId),
      pushOn: this.pushSend !== undefined,
      subscriptions: this.store.listPushSubscriptions(session.familyId),
      cookieId: session.cookieId
    }
  }

  // @tag:child-request-notify
  private async telegramOf (familyId: string): Promise<NotifyContext['telegram']> {
    if (!this.telegram) return null
    const telegram = this.telegram
    const { telegramEnabled, telegramChatId } = this.notifySettingsOf(familyId)
    const bot = await this.telegramName('', () => telegram.username()).catch(() => null)
    if (!telegramChatId) return { enabled: telegramEnabled, chatId: '', chat: null, problem: null, bot }
    try {
      const chat = await this.telegramName(telegramChatId, async () => (await telegram.chat(telegramChatId)).title)
      return { enabled: telegramEnabled, chatId: telegramChatId, chat, problem: null, bot }
    } catch (error) {
      return { enabled: telegramEnabled, chatId: telegramChatId, chat: null, problem: messageOf(error), bot }
    }
  }

  /** `chatId` '' is the bot itself. */
  private async telegramName (chatId: string, ask: () => Promise<string>): Promise<string> {
    const known = this.telegramNames.get(chatId)
    if (known && this.now() - known.at < TELEGRAM_NAME_TTL_MS) return known.name
    const name = await ask()
    this.telegramNames.set(chatId, { name, at: this.now() })
    return name
  }

  // @tag:child-request-notify
  private async notifyIntent (session: StoredSession, name: string, body: Record<string, unknown>): Promise<void> {
    if (name === 'notify-browser-remove') return this.store.deletePushSubscriptionById(session.familyId, requireString(body, 'id'))
    if (name === 'notify-push-test') {
      const pushed = await this.pushToFamily(session.familyId, JSON.stringify(TEST_PAYLOAD))
      console.log(`test notice for family ${session.familyId}: ${pushResult(pushed)}`)
      if (pushed.subscriptions === 0) throw new BadRequestError('Ни один браузер не подписан на уведомления', 'включите «Уведомлять на этом устройстве» выше')
      if (pushed.sent === 0) throw new ParentConsoleError(`Ни один браузер не принял пробное уведомление: ${pushed.failed.join(', ') || 'подписки сняты службой push'}`, 'включите уведомления в браузере заново')
      return
    }
    const telegram = this.telegram
    if (!telegram) throw new BadRequestError('Telegram на сервере не настроен', 'серверу нужен токен бота — переменная TELEGRAM_BOT_TOKEN')
    const settings = this.notifySettingsOf(session.familyId)
    if (name === 'notify-telegram-test') {
      if (!settings.telegramChatId) throw new BadRequestError('Группа Telegram не задана', 'укажите id группы выше')
      try {
        await telegram.send(settings.telegramChatId, TELEGRAM_TEST_TEXT)
      } catch (error) {
        throw new ParentConsoleError(`Telegram не принял пробное сообщение: ${messageOf(error)}`, 'проверьте, что бот всё ещё в группе')
      }
      console.log(`sent Telegram test notice for family ${session.familyId}`)
      return
    }
    // notify-telegram: the switch alone, or a new group checked by asking Telegram about it; the first group turns Telegram on
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : settings.telegramEnabled || (body.chatId !== undefined && !settings.telegramChatId)
    let chatId = settings.telegramChatId
    if (body.chatId !== undefined) {
      const given = requireString(body, 'chatId').trim()
      if (!isChatId(given)) throw new BadRequestError(`«${given}» — не id группы Telegram`, 'id группы — число, обычно с минусом: -1001234567890')
      try {
        const chat = await telegram.chat(given)
        chatId = chat.id
        this.telegramNames.set(chatId, { name: chat.title, at: this.now() })
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error
        const bot = await this.telegramName('', () => telegram.username()).catch(() => 'бота')
        throw new BadRequestError(`Бот не видит группу ${given}: ${error.message}`, `добавьте ${bot} в группу и проверьте id`)
      }
    }
    if (enabled && !chatId) throw new BadRequestError('Группа Telegram не задана', 'сначала укажите id группы')
    this.store.saveNotifySettings(session.familyId, { telegramEnabled: enabled, telegramChatId: chatId })
  }

  /**
   * The code a child's device enters to join the family. Until it is used the family changes
   * without any action of ours, so the poll tightens — the one case the browser used to poll
   * every five seconds for.
   */
  // @tag:parent-invitation
  private async invitationsOf (session: StoredSession): Promise<ViewContext['invitations']> {
    try {
      return { items: await this.clientFor(session).parentInvitations() }
    } catch (error) {
      const { failure } = describeFailure(error)
      return { problem: failure.hint ? `${failure.title} — ${failure.hint}` : failure.title }
    }
  }

  private async handleAddDeviceToken (request: IncomingMessage, response: ServerResponse): Promise<void> {
    const session = this.requireSession(request)
    const token = await this.serial(session.cookieId, () => this.clientFor(session).createAddDeviceToken())
    this.fastUntil = this.now() + TOKEN_LIFETIME_MS
    send(response, 200, token)
  }

  // --- состояние --------------------------------------------------------------------------

  private clientFor (session: StoredSession): SyncClient {
    return new SyncClient({
      api: this.api,
      subject: { kind: 'session', authToken: session.sessionToken, sessionId: session.sessionId, userId: session.userId },
      storage: this.store.storageFor(session.cookieId)
    })
  }

  private remember (cookieId: string, state: FamilyState): void {
    this.lastKnown.set(cookieId, { state, at: this.now() })
  }

  /**
   * Serves the freshest state it can. When the sync server is unreachable the last known state is
   * still served — but marked with `staleSince`, never silently.
   */
  private async stateOf (session: StoredSession): Promise<{ state: FamilyState, staleSince?: number }> {
    const known = this.lastKnown.get(session.cookieId)
    if (known && this.now() - known.at < this.currentPollMs()) {
      return known.failedSince === undefined ? { state: known.state } : { state: known.state, staleSince: known.failedSince }
    }
    try {
      const state = await this.serial(session.cookieId, () => this.clientFor(session).sync())
      this.remember(session.cookieId, state)
      return { state }
    } catch (error) {
      const failedSince = known?.failedSince ?? this.now()
      if (known) {
        this.lastKnown.set(session.cookieId, { ...known, failedSince })
        if (describeFailure(error).failure.kind === 'sync-unreachable') return { state: known.state, staleSince: failedSince }
      }
      throw error
    }
  }

  private currentPollMs (): number {
    return this.now() < this.fastUntil ? this.fastPollMs : this.pollMs
  }

  private async pollAll (): Promise<void> {
    if (this.watchers.size === 0) return
    for (const session of this.store.listSessions()) {
      const known = this.lastKnown.get(session.cookieId)
      if (known && this.now() - known.at < this.currentPollMs()) continue
      try {
        const state = await this.serial(session.cookieId, () => this.clientFor(session).sync())
        const changed = known === undefined || fingerprint(known.state) !== fingerprint(state)
        this.remember(session.cookieId, state)
        if (changed) this.notify(session.cookieId)
      } catch {
        // The next view request reports the failure to the person; a background poll has no reader.
        if (known) this.lastKnown.set(session.cookieId, { ...known, failedSince: known.failedSince ?? this.now() })
      }
    }
  }

  /** One session talks to the sync server one request at a time, so a poll never merges over a push. */
  private serial<T> (cookieId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.work.get(cookieId) ?? Promise.resolve()
    const next = previous.then(work, work)
    this.work.set(cookieId, next.catch(() => undefined))
    return next
  }

  // --- сессия -----------------------------------------------------------------------------

  private sessionOf (request: IncomingMessage): StoredSession | undefined {
    const cookieId = readCookie(request.headers.cookie, COOKIE_NAME)
    if (!cookieId) return undefined
    const session = this.store.findSession(cookieId)
    if (session) this.store.touchSession(cookieId)
    return session
  }

  private requireSession (request: IncomingMessage): StoredSession {
    const session = this.sessionOf(request)
    if (!session) {
      throw new SessionGoneError('no parent session for this browser', 'sign in again')
    }
    return session
  }

  private fail (response: ServerResponse, error: unknown): void {
    const { status, failure } = describeFailure(error)
    if (response.headersSent) {
      response.end()
      return
    }
    send(response, status, { error: failure })
  }
}

/**
 * What the family state looks like to the protocol: the per-collection versions the client would
 * send in the next pull. Two states with the same fingerprint hold the same data.
 * `fullVersion` is not usable here — it carries the licence status, not a change counter.
 */
const fingerprint = (state: FamilyState): string => JSON.stringify(toClientStatus(state))

function send (response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
  response.end(text)
}

async function readJson (request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 1_000_000) throw new BadRequestError('request body is larger than 1 MB')
    chunks.push(chunk as Buffer)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new BadRequestError('request body must be a JSON object')
    return parsed as Record<string, unknown>
  } catch (error) {
    throw error instanceof BadRequestError ? error : new BadRequestError('request body is not valid JSON')
  }
}

function requireString (body: Record<string, unknown>, field: string): string {
  const value = body[field]
  if (typeof value !== 'string' || value === '') throw new BadRequestError(`${field} must be a non-empty string`)
  return value
}

/** The name the browser used, as nginx forwards it — the BFF has no other way to know it. */
function publicUrl (request: IncomingMessage): string | undefined {
  const host = firstHeader(request, 'x-forwarded-host') ?? request.headers.host
  if (!host) return undefined
  return `${firstHeader(request, 'x-forwarded-proto') ?? 'https'}://${host}`
}

function firstHeader (request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name]
  return (Array.isArray(value) ? value[0] : value)?.split(',')[0].trim() || undefined
}

function readCookie (header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return decodeURIComponent(rest.join('='))
  }
  return undefined
}

function cookie (name: string, value: string, maxAgeSeconds = 90 * 24 * 60 * 60): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`
}

// @tag:child-request-notify
const NOTIFY_INTENTS = ['notify-telegram', 'notify-telegram-test', 'notify-push-test', 'notify-browser-remove']
const TELEGRAM_NAME_TTL_MS = 10 * 60 * 1000
const TELEGRAM_TEST_TEXT = 'Пробное сообщение TimeLimit Control: так будут приходить просьбы ребёнка'

interface PushResult { subscriptions: number, sent: number, removed: number, failed: string[] }

/** `removed` — dropped on 404/410; in brackets — the push service's host and its answer, `no answer` when there was none. */
const pushResult = (result: PushResult): string =>
  `web push to ${result.subscriptions} subscriptions, sent ${result.sent}, removed ${result.removed}, failed ${result.failed.length}${result.failed.length ? ` (${result.failed.join(', ')})` : ''}`

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

// @tag:adult-role
const DELETE_FAMILY_WORD = 'удалить'
const SIGNING_OUT_INTENTS = ['family-leave', 'family-delete']
const FAMILY_INTENTS = ['invite-parent', 'revoke-invitation', 'adult-role', 'adult-remove', 'child-mail', 'invitation-confirm', 'device-join-confirm', 'invitation-mail']
const ADMIN_INTENTS = [...FAMILY_INTENTS, 'family-delete']

/**
 * The server refuses a sync action of too low a role only as `shouldDoFullSync`, which names no
 * reason; asking here first turns that into words. The server stays the authority.
 */
// @tag:adult-role
function neededRole (name: string, body: Record<string, unknown>, userId: string): AdultRole {
  if (name === 'family-leave') return 'member'
  if (name === 'adult-rename') return body.user === userId ? 'member' : 'admin'
  return ADMIN_INTENTS.includes(name) ? 'admin' : 'manager'
}

function assertRoleAllows (state: FamilyState, userId: string, name: string, body: Record<string, unknown>): void {
  const role = roleOf(parents(state).find((user) => user.id === userId))
  const needed = neededRole(name, body, userId)
  if (!roleAllows(role, needed)) {
    throw new RefusedError(
      `your role in the family is «${ROLE_TITLES[role]}», and «${name}» needs «${ROLE_TITLES[needed]}»`,
      'an admin of the family can change your role on the «Семья» screen'
    )
  }
}

function optionalRole (body: Record<string, unknown>): AdultRole | undefined {
  if (body.role === undefined) return undefined
  if (!isAdultRole(body.role)) throw new BadRequestError('role must be admin, manager or member')
  return body.role
}

// @tag:family-join-link
// Консоль и BFF живут на одном адресе: /console/ и /api/; браузер называет его в Origin.
function invitationLink (request: IncomingMessage, mail: string): string {
  const origin = request.headers.origin ?? (request.headers.referer ? new URL(request.headers.referer).origin : undefined)
  if (!origin) throw new BadRequestError('the request names no Origin, so the invitation link has no address', 'send the letter from the web console in a browser')
  return `${origin}/console/#/invite/${encodeURIComponent(mail.trim().toLowerCase())}`
}

// @tag:family-join-google
function optionalMail (body: Record<string, unknown>): string | null {
  if (body.mail === null || body.mail === '') return null
  if (typeof body.mail !== 'string') throw new BadRequestError('mail must be a string or null')
  return body.mail.trim()
}

const badRole = (): never => { throw new BadRequestError('role must be admin, manager or member') }

/**
 * Only a suggestion for the name field, which the person sees and may change; the sync server
 * verifies the token itself, so reading the claims without checking the signature is enough here.
 */
function givenNameOf (idToken: string): string {
  try {
    const claims = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { given_name?: unknown }
    return typeof claims.given_name === 'string' ? claims.given_name : ''
  } catch {
    return ''
  }
}

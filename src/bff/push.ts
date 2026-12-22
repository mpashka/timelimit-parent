import { createHash, timingSafeEqual } from 'node:crypto'
import { sendNotification, type PushSubscription } from 'web-push'

// @tag:child-request-notify

/** The VAPID pair the push services know this BFF by; without it Web Push is off. */
export interface PushConfig { publicKey: string, privateKey: string, subject: string }

export type { PushSubscription }

/**
 * Delivers one payload to one browser. Rejects with `statusCode` when the push service refuses —
 * 404 and 410 mean the subscription is gone for good.
 */
export type PushSend = (subscription: PushSubscription, payload: string) => Promise<void>

/** What the sync server posts to `/internal/child-request` — its `ChildRequestNotice`. */
export interface ChildRequestNotice {
  familyId: string
  requestId: string
  childName: string
  deviceName: string
  /** empty when the child asks for the whole category */
  appTitle: string
  categoryTitle: string
  word: string
}

const PUSH_TTL_SECONDS = 12 * 60 * 60
const PUSH_TIMEOUT_MS = 10_000

export function pushConfigFromEnv (env: NodeJS.ProcessEnv): PushConfig | undefined {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim()
  const privateKey = env.VAPID_PRIVATE_KEY?.trim()
  const subject = env.VAPID_SUBJECT?.trim()
  return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : undefined
}

export function webPushSend (config: PushConfig): PushSend {
  return async (subscription, payload) => {
    await sendNotification(subscription, payload, { vapidDetails: config, TTL: PUSH_TTL_SECONDS, urgency: 'high', timeout: PUSH_TIMEOUT_MS })
  }
}

/** Compares digests, so neither the length nor the first differing byte of the secret leaks through timing. */
export function sameSecret (given: string, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(given), digest(expected))
}

/** The first line of every notice about a request. */
export const childRequestTitle = (notice: ChildRequestNotice): string =>
  `${notice.childName} просит ${notice.appTitle || `всю категорию «${notice.categoryTitle}»`}`

/**
 * What the notification says: the same lines as the Telegram message (`childRequestText`). `url` is
 * relative to the service worker's scope (`/console/`); `tag` makes a repeat replace, not pile up.
 */
export function childRequestPayload (notice: ChildRequestNotice): { title: string, body: string, url: string, tag: string } {
  return {
    title: childRequestTitle(notice),
    body: [
      notice.appTitle && notice.categoryTitle ? `Категория: ${notice.categoryTitle}` : null,
      notice.word ? `«${notice.word}»` : null,
      `Устройство: ${notice.deviceName}`
    ].filter((line) => line !== null).join('\n'),
    url: '#/requests',
    tag: notice.requestId
  }
}

/** What a test send looks like in a browser: replaces an earlier test, never a request. */
export const TEST_PAYLOAD = { title: 'Пробное уведомление', body: 'Так будут приходить просьбы ребёнка', url: '#/requests', tag: 'test' }

/** Order matters: Yandex, Edge and Opera say «Chrome» too, Chrome says «Safari». */
const BROWSERS: Array<[RegExp, string]> = [
  [/YaBrowser|YaSearchBrowser/, 'Яндекс Браузер'],
  [/EdgA?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/SamsungBrowser/, 'Samsung Internet'],
  [/Firefox\/|FxiOS/, 'Firefox'],
  [/Chrome\/|CriOS/, 'Chrome'],
  [/Safari\//, 'Safari']
]
const SYSTEMS: Array<[RegExp, string]> = [
  [/Android/, 'Android'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux']
]

/** «Chrome · Android» for the list of subscribed browsers; a browser subscribed before the user agent was kept says so. */
export function describeUserAgent (userAgent: string): string {
  if (!userAgent) return 'браузер не записан'
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'браузер'
  const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1]
  return system ? `${browser} · ${system}` : browser
}

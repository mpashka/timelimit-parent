// web-push ships no types; only what src/bff/push.ts uses. @tag:child-request-notify
declare module 'web-push' {
  export interface PushSubscription { endpoint: string, keys: { p256dh: string, auth: string } }
  export interface RequestOptions {
    vapidDetails?: { subject: string, publicKey: string, privateKey: string }
    TTL?: number
    urgency?: 'very-low' | 'low' | 'normal' | 'high'
    timeout?: number
  }
  export class WebPushError extends Error {
    statusCode: number
    body: string
  }
  export function sendNotification (subscription: PushSubscription, payload: string, options?: RequestOptions): Promise<{ statusCode: number }>
}

import { useEffect, useState } from 'preact/hooks'
import { push } from './api.ts'
import { errorText } from './format.ts'

// @tag:child-request-notify

type PushState = 'loading' | 'server-off' | 'unsupported' | 'ios-browser' | 'denied' | 'on' | 'off'

const supported = (): boolean => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

/** Safari on iPhone and iPad gives push only to the console added to the Home Screen. */
const appleBrowser = (): boolean =>
  (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) &&
  !matchMedia('(display-mode: standalone)').matches

const keyBytes = (key: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0))

async function currentSubscription (): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration()
  return (await registration?.pushManager.getSubscription()) ?? null
}

/** Registered at start so it is active by the first tap; the console works without it. */
export function registerServiceWorker (): void {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((ex: unknown) => console.warn('service worker not registered', ex))
    // a tap on a notification while the console is open: open the panel without reloading the page
    navigator.serviceWorker.addEventListener('message', (event: MessageEvent<{ hash?: string }>) => {
      if (event.data?.hash) location.hash = event.data.hash
    })
  }
}

/**
 * «Notify on this device»: permission is asked only on the tap. An existing subscription is sent
 * again on open — signing out drops it at the BFF, while the browser keeps it.
 */
export function PushToggle ({ onChange }: { onChange?: () => void } = {}) {
  const [state, setState] = useState<PushState>('loading')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    void (async () => {
      const { publicKey } = await push.key()
      if (!publicKey) return setState('server-off')
      setKey(publicKey)
      if (!supported()) return setState(appleBrowser() ? 'ios-browser' : 'unsupported')
      if (Notification.permission === 'denied') return setState('denied')
      const subscription = Notification.permission === 'granted' ? await currentSubscription() : null
      if (subscription) await push.subscribe(subscription.toJSON())
      setState(subscription ? 'on' : 'off')
    })().catch((ex: unknown) => {
      setProblem(errorText(ex).title)
      setState((now) => now === 'loading' ? 'server-off' : now)
    })
  }, [])

  const toggle = async (on: boolean) => {
    setBusy(true)
    setProblem(null)
    try {
      if (on) {
        const permission = await Notification.requestPermission()
        if (permission !== 'granted') return setState(permission === 'denied' ? 'denied' : 'off')
        const registration = await navigator.serviceWorker.ready
        const subscription = await registration.pushManager.getSubscription() ??
          await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) })
        await push.subscribe(subscription.toJSON())
        setState('on')
        onChange?.()
      } else {
        const subscription = await currentSubscription()
        if (subscription) {
          await push.unsubscribe(subscription.endpoint)
          await subscription.unsubscribe()
        }
        setState('off')
        onChange?.()
      }
    } catch (ex) {
      setProblem(errorText(ex).title)
    } finally {
      setBusy(false)
    }
  }

  if (state === 'loading' || (state === 'server-off' && problem === null)) return null
  if (state === 'server-off') return <p class='muted small'>Уведомления не настроены: {problem}</p>
  if (state === 'ios-browser') {
    return <p class='muted small'>На iPhone и iPad уведомления приходят только в TimeLimit Control, добавленный на экран «Домой»: «Поделиться» → «На экран „Домой“», и открыть его оттуда.</p>
  }
  if (state === 'unsupported') return <p class='muted small'>Этот браузер не умеет уведомления.</p>
  return (
    <>
      <label class={`switch own ${busy ? 'pressed' : ''}`}>
        <span class='grow'>
          Уведомлять на этом устройстве
          {state === 'denied' ? <small class='muted'>Уведомления запрещены в настройках браузера для этого сайта — разрешите их там.</small> : null}
        </span>
        {busy ? <span class='spinner' aria-hidden='true' /> : null}
        <input type='checkbox' role='switch' checked={state === 'on'} disabled={busy || state === 'denied'}
          onChange={(event) => { const on = event.currentTarget.checked; event.currentTarget.checked = state === 'on'; void toggle(on) }} />
      </label>
      {/* push service takes the message, Android does not show it while the browser app's notifications are off there (2026-12-12) */}
      {state === 'on' ? <p class='muted small'>Нет уведомлений? Проверьте, что уведомления браузера разрешены в настройках Android.</p> : null}
      {problem ? <p class='muted small'>Не получилось: {problem}</p> : null}
    </>
  )
}

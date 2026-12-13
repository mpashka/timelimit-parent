import { type ComponentChildren, render } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { type CodeView, type FamilyView, type RequestsView, intent, view, listenChanged, loadWebConfig, signOut, type WebConfig } from './api.ts'
import { clockOf, errorText } from './format.ts'
import { AppCard, Apps } from './apps.tsx'
import { Devices } from './devices.tsx'
import { DeleteFamily, Parents } from './parents.tsx'
import { roleOf } from '../shared/adult-role.ts'
import { Requests } from './requests.tsx'
import { PushToggle, registerServiceWorker } from './push.tsx'
import { Notify, NotifyChannels } from './notify.tsx'
import { CategoryDetails } from './category.tsx'
import { Icon, type IconName } from './icons.tsx'
import { ViewCategories } from './view-categories.tsx'
import { ViewApps, ViewDeviceApps } from './view-apps.tsx'
import { ViewDevices } from './view-devices.tsx'
import { DayStats, type StatsScope } from './day-stats.tsx'
import { ManageCategories } from './manage-categories.tsx'
import { ManageSchedules } from './manage-schedules.tsx'
import { AddChildForm, AddDevice } from './setup.tsx'
import { JoinPage } from './join.tsx'
import { SignIn } from './signin.tsx'
import { Sites } from './sites.tsx'
import { remarkOf } from './remarks.ts'
import { clearLocal, forgetLegacySecrets, readLocal, writeLocal } from './store.ts'
import { Account, App, type AppContext, type IntentCall, Toast, type ToastMessage, useView, WAIT_INDICATOR_DELAY_MS, type Work } from './ui.tsx'

// @tag:parent-console

/** The page is told about changes, so this is only a safety net for an event stream that died quietly. */
const SAFETY_RELOAD_MS = 5 * 60 * 1000
const CLOCK_MS = 30000
const CODE_SHOWN_MS = 60000

/** Nav: the same two groups on every screen; `nested` is View.Devices.Apps under View.Devices, `gap` parts Schedules and Sites from the rest. */
const NAV: Array<{ title: string, icon: IconName, items: Array<{ path: string, title: string, nested?: boolean, gap?: boolean }> }> = [
  {
    title: 'Просмотр',
    icon: 'eye',
    items: [
      { path: 'view/categories', title: 'Категории' },
      { path: 'view/apps', title: 'Приложения' },
      { path: 'view/devices', title: 'Устройства' },
      { path: 'view/devices/apps', title: 'Приложения', nested: true }
    ]
  },
  {
    title: 'Управление',
    icon: 'sliders',
    items: [
      { path: 'manage/categories', title: 'Категории' },
      { path: 'manage/apps', title: 'Приложения' },
      { path: 'manage/devices', title: 'Устройства' },
      { path: 'manage/schedules', title: 'Расписания', gap: true },
      { path: 'manage/sites', title: 'Сайты' }
    ]
  }
]

const FAMILY = 'family'
const NOTIFY = 'notify' // @tag:child-request-notify

/** Screens for the whole family, under the line of the Nav: they work with no child in the family yet. */
const FAMILY_SCREENS: Record<string, string> = { [FAMILY]: 'Семья', [NOTIFY]: 'Уведомления' }

/** What a route draws: its Nav.Item, the view it loads and the screen. */
interface Screen { nav: string, view: string | null, body: ComponentChildren }

/** Statistics by day keep the Nav.Item of the list they are opened from. */
const STATS_NAV: Record<StatsScope, string> = { all: 'view/categories', category: 'view/categories', app: 'view/apps', device: 'view/devices' }

function screenOf (address: string): Screen {
  const [route] = address.split('?')
  const [, rest] = /^(?:view|manage)\/[a-z]+\/(.+)$/.exec(route) ?? []
  if (route === 'view/apps') return { nav: route, view: 'now', body: <ViewApps /> }
  if (route === 'view/devices') return { nav: route, view: 'now', body: <ViewDevices /> }
  const deviceApps = /^view\/devices\/apps(?:\/(.+))?$/.exec(route)
  if (deviceApps) return { nav: 'view/devices/apps', view: 'now', body: <ViewDeviceApps deviceId={deviceApps[1] === undefined ? null : decodeURIComponent(deviceApps[1])} /> }
  const stats = /^view\/stats(?:\/(all|device|category|app)(?:\/(.+))?)?$/.exec(route)
  if (stats) {
    const scope = (stats[1] ?? 'all') as StatsScope
    return { nav: STATS_NAV[scope], view: 'stats', body: <DayStats scope={scope} id={stats[2] === undefined ? null : decodeURIComponent(stats[2])} /> }
  }
  if (route === 'manage/categories') return { nav: route, view: 'categories', body: <ManageCategories /> }
  if (route.startsWith('manage/categories/')) return { nav: 'manage/categories', view: `category/${rest}`, body: <CategoryDetails /> }
  if (route === 'manage/apps') return { nav: route, view: 'apps', body: <Apps categoryId={new URLSearchParams(address.split('?')[1] ?? '').get('category')} /> }
  if (route.startsWith('manage/apps/')) return { nav: 'manage/apps', view: `app/${rest}`, body: <AppCard /> }
  if (route === 'manage/devices') return { nav: route, view: 'devices', body: <Devices /> }
  if (route === 'manage/devices/add') return { nav: 'manage/devices', view: null, body: <AddDevice /> }
  if (route === 'manage/schedules') return { nav: route, view: 'schedules', body: <ManageSchedules /> }
  if (route === 'manage/sites') return { nav: route, view: 'sites', body: <Sites /> }
  if (route === FAMILY) return { nav: FAMILY, view: 'parents', body: <Parents /> }
  if (route === NOTIFY) return { nav: NOTIFY, view: 'notify', body: <Notify /> }
  if (route === `${NOTIFY}/channels`) return { nav: NOTIFY, view: 'notify', body: <NotifyChannels /> }
  if (route === 'family/delete') return { nav: FAMILY, view: 'parents', body: <DeleteFamily /> }
  return { nav: 'view/categories', view: 'now', body: <ViewCategories /> }
}

/** Addresses before the Nav (tim-95): a bookmark or a link in a letter still opens the same screen. */
const MOVED: Array<[RegExp, string]> = [
  [/^$/, 'view/categories'],
  [/^apps$/, 'manage/apps'],
  [/^app\//, 'manage/apps/'],
  [/^category\//, 'manage/categories/'],
  [/^bans$/, 'manage/schedules'],
  [/^sites$/, 'manage/sites'],
  [/^tablets$/, 'manage/devices'],
  [/^device$/, 'manage/devices/add'],
  [/^parents$/, FAMILY],
  [/^family-delete$/, 'family/delete']
]

function currentRoute (): string {
  const route = location.hash.replace(/^#\/?/, '')
  const moved = MOVED.find(([from]) => from.test(route))
  if (moved === undefined) return route
  const target = route.replace(moved[0], moved[1])
  history.replaceState(history.state, '', `#/${target}`)
  return target
}

function useRoute (): string {
  const [route, setRoute] = useState(currentRoute())
  useEffect(() => {
    const listener = () => setRoute(currentRoute())
    addEventListener('hashchange', listener)
    return () => removeEventListener('hashchange', listener)
  }, [])
  return route
}

function Root ({ config }: { config: WebConfig }) {
  const [signedOut, setSignedOut] = useState(false)
  const [revision, setRevision] = useState(0)
  const reload = () => setRevision((value) => value + 1)
  const family = useView<FamilyView>(signedOut ? null : 'family', undefined, revision, (ex) => {
    if (errorText(ex).signInAgain) setSignedOut(true)
  })

  useEffect(() => {
    if (signedOut) return
    const stop = listenChanged(reload)
    const safety = setInterval(reload, SAFETY_RELOAD_MS)
    const onVisible = () => { if (document.visibilityState === 'visible') reload() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { stop(); clearInterval(safety); document.removeEventListener('visibilitychange', onVisible) }
  }, [signedOut])

  const leave = async () => {
    try {
      await signOut()
    } finally {
      clearLocal()
      setSignedOut(true)
    }
  }

  if (signedOut) return <SignIn googleClientId={config.googleClientId} onSignedIn={() => { setSignedOut(false); reload() }} />
  if (!family.data) {
    return (
      <main class='page'>
        <p class='muted'>{family.problem ? `Не удалось загрузить семью: ${family.problem}` : 'Загружаем семью…'}</p>
        {family.problem ? <button type='button' onClick={reload}>Повторить</button> : null}
        <button type='button' class='link' onClick={() => void leave()}>Выйти</button>
      </main>
    )
  }
  return <Console family={family.data} familyStale={family.staleSince} revision={revision} reload={reload} leave={leave} />
}

function Console ({ family, familyStale, revision, reload, leave }: {
  family: FamilyView, familyStale: number | null, revision: number, reload: () => void, leave: () => Promise<void>
}) {
  const route = useRoute()
  const [childId, setChildId] = useState(readLocal('child') ?? '')
  const [now, setNow] = useState(Date.now())
  const [pending, setPending] = useState<AppContext['pending']>(null)
  const [toast, setToast] = useState<ToastMessage | null>(null)
  // The panel is an entry of the browser history, so the phone's «back» closes it instead of leaving the page.
  const [bellOpen, setBellOpen] = useState(() => history.state?.panel === 'requests')
  const [panelRevision, setPanelRevision] = useState(0)
  const openBell = () => {
    history.pushState({ panel: 'requests' }, '', location.href)
    setBellOpen(true)
  }
  const closeBell = () => {
    if (history.state?.panel === 'requests') history.back()
    else setBellOpen(false)
  }
  useEffect(() => {
    const onPop = () => setBellOpen(history.state?.panel === 'requests')
    addEventListener('popstate', onPop)
    return () => removeEventListener('popstate', onPop)
  }, [])
  useEffect(() => {
    if (route !== 'requests') return
    history.replaceState(null, '', '#/')
    dispatchEvent(new HashChangeEvent('hashchange'))
    openBell()
  }, [route])
  const toastId = useRef(0)

  const [navOpen, setNavOpen] = useState(false)
  useEffect(() => { setNavOpen(false) }, [route])
  const screen = screenOf(route)
  const kids = family.children
  const child = kids.find((kid) => kid.id === childId) ?? kids[0]
  const viewName = child === undefined && !(screen.nav in FAMILY_SCREENS) ? null : screen.view
  const screenView = useView<unknown>(viewName, child?.id, revision)
  const latest = useRef<unknown>(null)
  latest.current = screenView.data

  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), CLOCK_MS)
    return () => clearInterval(clock)
  }, [])
  useEffect(() => { setNow(Date.now()) }, [revision])
  useEffect(() => { setToast((current) => current?.kind === 'done' ? null : current) }, [route])
  const parent = family.parents.find((person) => person.id === family.signedInUserId)
  const role = roleOf(parent)
  useEffect(() => {
    document.body.classList.toggle('read-only', role === 'member')
    return () => document.body.classList.remove('read-only')
  }, [role])

  const showError = (ex: unknown) => {
    const text = errorText(ex)
    setToast({ id: ++toastId.current, kind: 'error', text: text.title, hint: text.hint, signInAgain: text.signInAgain ? () => void leave() : undefined })
  }

  const runUndo = (undo: (fresh: unknown) => IntentCall) => {
    let call: IntentCall
    try {
      call = undo(latest.current)
    } catch (ex) {
      showError(ex)
      return
    }
    void run({ key: 'undo', ...call, done: 'Отменено' })
  }

  const run = async (work: Work): Promise<boolean> => {
    setPending({ key: work.key, waiting: false })
    const timer = setTimeout(() => setPending({ key: work.key, waiting: true }), WAIT_INDICATOR_DELAY_MS)
    try {
      const answer = await intent(work.intent, { child: child?.id, ...work.body, ...(viewName === null ? {} : { view: viewName }) })
      if (answer.signedOut) {
        location.hash = '#/'
        void leave()
        return true
      }
      if (answer.data === undefined) reload()
      else screenView.set(answer.data)
      setPanelRevision((value) => value + 1)
      const undo = work.undo
      setToast({ id: ++toastId.current, kind: 'done', text: work.done, undo: undo && (() => runUndo(undo)) })
      return true
    } catch (ex) {
      showError(ex)
      return false
    } finally {
      clearTimeout(timer)
      setPending(null)
    }
  }

  if (!child) {
    const familyScreen = screen.nav in FAMILY_SCREENS
    return (
      <App.Provider value={{ family, now, view: screenView.data, pending, run, showError, role, reload }}>
        <main class='page signin' data-remark={remarkOf(screen.nav)}>
          {familyScreen ? screenView.data === null ? <p class='muted'>{screenView.problem ?? 'Загружаем…'}</p> : screen.body : null}
          {familyScreen ? null : role === 'member' ? <p>В семье пока нет детей — добавит их управляющий или админ.</p> : <AddChildForm run={run} />}
          <p>{familyScreen ? <a href='#/'>← Назад</a> : <a href='#/family'>Семья</a>}</p>
          <button type='button' class='link' onClick={() => void leave()}>Выйти</button>
          <Toast toast={toast} close={() => setToast(null)} />
        </main>
      </App.Provider>
    )
  }

  const context: AppContext = { family, child, now, view: screenView.data, pending, run, showError, role, reload }
  const stale = screenView.staleSince ?? familyStale
  const askToLeave = () => {
    if (confirm('Выйти из TimeLimit Control? Для входа снова понадобится Google-аккаунт или код из письма.')) void leave()
  }
  const waiting = family.waitingRequests?.[child.id] ?? 0
  // A Nav link pressed while the requests panel is open replaces the panel's history entry, so «back» does not reopen it.
  const navigate = (event: MouseEvent) => {
    if (!bellOpen) return
    event.preventDefault()
    history.replaceState(null, '', (event.currentTarget as HTMLAnchorElement).getAttribute('href'))
    setBellOpen(false)
    dispatchEvent(new HashChangeEvent('hashchange'))
  }
  const where = NAV.flatMap((group) => group.items.map((item) => ({ group: group.title, ...item }))).find((item) => item.path === screen.nav)

  return (
    <App.Provider value={context}>
      <header class='top' data-remark={remarkOf('header')}>
        <button type='button' class='nav-open' aria-label='Разделы' aria-expanded={navOpen} onClick={() => setNavOpen(true)}><Icon name='menu' /></button>
        <div class='where'>{where ? <><span class='muted small'>{where.group}</span><b>{where.title}</b></> : <b>{FAMILY_SCREENS[screen.nav] ?? 'Семья'}</b>}</div>
        <div class='who'>
          {kids.length > 1
            ? (
              <div class='segmented' role='tablist'>
                {kids.map((kid) => (
                  <button type='button' role='tab' aria-selected={kid.id === child.id} key={kid.id}
                    onClick={() => { writeLocal('child', kid.id); setChildId(kid.id) }}>{kid.name}</button>
                ))}
              </div>
              )
            : <h1>{child.name}</h1>}
        </div>
        <button type='button' class={`bell ${bellOpen ? 'open' : ''}`} aria-expanded={bellOpen} onClick={() => (bellOpen ? closeBell() : openBell())}
          aria-label={waiting > 0 ? `Просьбы: ${waiting} ждёт ответа` : 'Просьбы'}>
          <svg viewBox='0 0 24 24' aria-hidden='true'><path d='M12 3a6 6 0 0 0-6 6v4l-2 3h16l-2-3V9a6 6 0 0 0-6-6zm-2 15a2 2 0 0 0 4 0' /></svg>
          {waiting > 0 ? <span class='count'>{waiting}</span> : null}
        </button>
        <details class='menu'>
          <summary aria-label='Аккаунт'>⋯</summary>
          <div class='card'>
            <Account parent={parent} serverUrl={family.serverUrl} />
            <button type='button' class='link' onClick={askToLeave}>Выйти</button>
          </div>
        </details>
      </header>
      {stale !== null
        ? <div class='banner'>Данные от {clockOf(stale)}: сервер синхронизации не отвечает, показано последнее известное.</div>
        : null}
      {screenView.problem
        ? <div class='banner'>Не обновилось: {screenView.problem}. <button type='button' class='link' onClick={reload}>Повторить</button></div>
        : null}
      {family.message ? <div class='banner'>Сообщение сервера: {family.message}</div> : null}
      <Nav current={screen.nav} open={navOpen} close={() => setNavOpen(false)} navigate={navigate} parentCode={role !== 'member'} />
      <main class='page' data-remark={remarkOf(screen.nav)}>
        {viewName !== null && screenView.data === null
          ? <p class='muted'>{screenView.problem ? <a href='#/'>← На главную</a> : 'Загружаем…'}</p>
          : screen.body}
      </main>
      {bellOpen ? <RequestsPanel childId={child.id} revision={revision + panelRevision} close={closeBell} /> : null}
      <Toast toast={toast} close={() => setToast(null)} />
    </App.Provider>
  )
}

/** Nav: a column at the left in a browser, a drawer from the left on a phone; Семья, Уведомления and Parent PIN under the line. */
function Nav ({ current, open, close, navigate, parentCode }: {
  current: string, open: boolean, close: () => void, navigate: (event: MouseEvent) => void, parentCode: boolean
}) {
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [open])
  const link = (path: string) => ({ href: `#/${path}`, onClick: navigate, 'aria-current': current === path ? 'page' as const : undefined })
  return (
    <>
      {open ? <div class='scrim nav-scrim' onClick={close} /> : null}
      <nav class={`nav ${open ? 'open' : ''}`} aria-label='Разделы' data-remark={remarkOf('nav')}>
        {NAV.map((group) => (
          <div key={group.title} class='nav-group'>
            <div class='nav-title'><Icon name={group.icon} />{group.title}</div>
            {group.items.map((item) => (
              <a key={item.path} class={`nav-item ${item.nested ? 'nested' : ''} ${item.gap ? 'gap' : ''}`} {...link(item.path)}>{item.title}</a>
            ))}
          </div>
        ))}
        <hr />
        <a class='nav-title' {...link(FAMILY)}><Icon name='users' />Семья</a>
        <a class='nav-title' {...link(NOTIFY)}><Icon name='bell' />Уведомления</a>
        {parentCode ? <ParentCode /> : null}
      </nav>
    </>
  )
}

/**
 * The bell opens over whatever screen is open: a panel at the side in a browser, the whole page
 * under the header on a phone — one component, the layout is the stylesheet's business.
 */
// @tag:child-request
function RequestsPanel ({ childId, revision, close }: { childId: string, revision: number, close: () => void }) {
  const requests = useView<RequestsView>('requests', childId, revision)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])
  return (
    <>
      <div class='scrim' onClick={close} />
      <aside class='panel' aria-label='Просьбы' data-remark={remarkOf('requests')}>
        <div class='row'>
          <h2>Просьбы</h2>
          <button type='button' class='link' onClick={close}>Закрыть</button>
        </div>
        <PushToggle />
        {requests.data
          ? <Requests view={requests.data} />
          : <p class='muted'>{requests.problem ? `Не загрузилось: ${requests.problem}` : 'Загружаем…'}</p>}
      </aside>
    </>
  )
}

/**
 * A key in the Nav; the six digits show only on a tap and hide after a minute, on a tap elsewhere
 * or when the page goes to the background — a child looking over the shoulder sees no code at rest.
 */
// @tag:parent-code
function ParentCode () {
  const [open, setOpen] = useState(false)
  return (
    <div class='code-menu'>
      <button type='button' class={`nav-title ${open ? 'open' : ''}`} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Icon name='key' />Код родителя
      </button>
      {open ? <CodePopup close={() => setOpen(false)} /> : null}
    </div>
  )
}

function CodePopup ({ close }: { close: () => void }) {
  const [now, setNow] = useState(Date.now())
  const [revision, setRevision] = useState(0)
  const [code, setCode] = useState<{ data?: CodeView, problem?: string }>({})
  const validUntil = code.data?.validUntil ?? null
  useEffect(() => {
    void view<CodeView>('code').then((answer) => setCode({ data: answer.data }), (ex: unknown) => setCode({ problem: errorText(ex).title }))
  }, [revision])
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000)
    const shown = setTimeout(close, CODE_SHOWN_MS)
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    const onHidden = () => { if (document.visibilityState === 'hidden') close() }
    addEventListener('keydown', onKey)
    document.addEventListener('visibilitychange', onHidden)
    return () => { clearInterval(tick); clearTimeout(shown); removeEventListener('keydown', onKey); document.removeEventListener('visibilitychange', onHidden) }
  }, [])
  useEffect(() => {
    if (validUntil === null) return
    const timer = setTimeout(() => setRevision((value) => value + 1), Math.max(validUntil - Date.now(), 0) + 200)
    return () => clearTimeout(timer)
  }, [validUntil])
  const left = code.data ? Math.max(0, Math.min(30, Math.round((code.data.validUntil - now) / 1000))) : 0
  return (
    <>
      <div class='scrim clear' onClick={close} />
      <div class='card code-popup' role='dialog' aria-label='Код родителя'>
        {code.data
          ? (
            <>
              <div class='code'>
                <svg class='ring' viewBox='0 0 24 24' aria-hidden='true'>
                  <circle class='track' cx='12' cy='12' r='9.5' />
                  <circle class='arc' cx='12' cy='12' r='9.5' pathLength='30' stroke-dasharray={`${left} 30`} transform='rotate(-90 12 12)' />
                </svg>
                <span class='digits'>{code.data.code.slice(0, 3)} {code.data.code.slice(3)}</span>
              </div>
              <p class='muted small'>Код родителя, ещё {left} с. Введите его на детском планшете в «Родитель рядом».</p>
            </>
            )
          : <p class='muted small'>{code.problem ? `Код не получен: ${code.problem}` : code.data === null ? 'Сервер синхронизации не выдаёт код родителя: он старше обновления с просьбами ребёнка.' : 'Загружаем код…'}</p>}
      </div>
    </>
  )
}

forgetLegacySecrets()
registerServiceWorker() // @tag:child-request-notify
void loadWebConfig().then((config) => {
  const container = document.getElementById('app')!
  container.textContent = ''
  // @tag:family-join-google — the child's tablet opens this without any parent session
  const joining = /^join\/(.*)$/.exec(currentRoute())
  render(joining ? <JoinPage code={joining[1]} googleClientId={config.googleClientId} /> : <Root config={config} />, container)
  addEventListener('hashchange', () => { if (/^join\//.test(currentRoute()) !== Boolean(joining)) location.reload() })
})

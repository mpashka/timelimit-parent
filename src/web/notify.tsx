import { useState } from 'preact/hooks'
import type { NotifyView } from './api.ts'
import { PushToggle } from './push.tsx'
import { ActionButton, RowMenu, Switch, useFamily, useScreen, type Work } from './ui.tsx'

// @tag:child-request-notify

const dateOf = (timestamp: number): string =>
  new Date(timestamp).toLocaleString('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const telegramSwitch = (enabled: boolean) => (): Work => ({
  key: 'telegram-enabled',
  intent: 'notify-telegram',
  body: { enabled: !enabled },
  done: enabled ? 'Просьбы больше не приходят в Telegram' : 'Просьбы приходят в Telegram',
  undo: () => ({ intent: 'notify-telegram', body: { enabled } })
})

const telegramTest = (): Work => ({ key: 'telegram-test', intent: 'notify-telegram-test', done: 'Пробное сообщение ушло в группу' })
const pushTest = (): Work => ({ key: 'push-test', intent: 'notify-push-test', done: 'Пробное уведомление ушло во все браузеры' })
const removeBrowser = (id: string, browser: string) => (): Work => ({ key: `remove-${id}`, intent: 'notify-browser-remove', body: { id }, done: `${browser} больше не получает уведомления` })

/** «Уведомления»: where the family's child requests go — for the whole family, so under the line next to «Семья». */
export function Notify () {
  const view = useScreen<NotifyView>()
  const { reload } = useFamily()
  return (
    <>
      <p class='muted'>Куда приходят просьбы ребёнка. Настройки общие на всю семью.</p>
      <Telegram telegram={view.telegram} />
      <section class='card'>
        <h2>Браузеры</h2>
        <PushToggle onChange={reload} />
        {view.push.on
          ? (
            <>
              <ul class='plain'>
                {view.push.browsers.map((browser) => (
                  <li key={browser.id} class='device-line'>
                    <div class='grow'>
                      {browser.browser}{browser.thisBrowser ? ' (этот)' : ''}
                      <div class='muted small'>
                        {browser.who ?? 'взрослый не в семье'} · подписан {dateOf(browser.subscribedAt)} ·{' '}
                        {browser.lastSentAt === null ? 'уведомлений ещё не было' : `последнее доставлено ${dateOf(browser.lastSentAt)}`}
                      </div>
                    </div>
                    <RowMenu title={browser.browser} subtitle={browser.who ?? undefined}>
                      <ActionButton class='item' work={removeBrowser(browser.id, browser.browser)}>Убрать</ActionButton>
                    </RowMenu>
                  </li>
                ))}
              </ul>
              {view.push.browsers.length === 0
                ? <p class='muted small'>Ни один браузер не подписан.</p>
                : <div class='chips'><ActionButton work={pushTest}>Отправить пробное</ActionButton></div>}
            </>
            )
          : <p class='muted small'>Уведомления браузера на сервере выключены: нет ключей VAPID.</p>}
      </section>
      <section class='card'>
        <h2>Android</h2>
        <p class='muted small'>Уведомление приходит на телефон родителя, пока на нём работает TimeLimit. Настроек нет.</p>
      </section>
    </>
  )
}

function Telegram ({ telegram }: { telegram: NotifyView['telegram'] }) {
  const { run, pending } = useFamily()
  const [chatId, setChatId] = useState('')
  if (telegram === null) {
    return (
      <section class='card'>
        <h2>Telegram</h2>
        <p class='muted small'>Бот Telegram на сервере не настроен.</p>
      </section>
    )
  }
  const change = (event: Event) => {
    event.preventDefault()
    const given = chatId.trim()
    void run({ key: 'telegram-chat', intent: 'notify-telegram', body: { chatId: given }, done: 'Группа задана' }).then((ok) => { if (ok) setChatId('') })
  }
  const bot = telegram.bot ?? 'бота'
  return (
    <section class='card'>
      <h2>Telegram</h2>
      {telegram.chatId
        ? <Switch on={telegram.enabled} work={telegramSwitch(telegram.enabled)}>Присылать просьбы в группу</Switch>
        : null}
      <p>
        {telegram.chatId
          ? telegram.chat
            ? <>Группа «{telegram.chat}» <span class='muted small'>id {telegram.chatId}</span></>
            : <>Группа {telegram.chatId}: <span class='muted'>{telegram.problem}</span></>
          : <span class='muted'>Группа не задана.</span>}
      </p>
      <form onSubmit={change}>
        <label>{telegram.chatId ? 'Сменить группу — id группы' : 'id группы'}
          <input inputMode='numeric' autocomplete='off' required placeholder='-1001234567890' value={chatId} onInput={(event) => setChatId(event.currentTarget.value)} />
        </label>
        <p class='muted small'>
          Добавьте {bot} в группу. id группы — число с минусом в адресе группы в <a href='https://web.telegram.org/a/' target='_blank' rel='noreferrer'>web.telegram.org/a</a> после «#».
          Перед сменой сервер спросит Telegram, видит ли бот эту группу.
        </p>
        <div class='chips'>
          <button type='submit' class='primary' disabled={pending !== null || chatId.trim() === ''}>{telegram.chatId ? 'Сменить' : 'Задать'}</button>
        </div>
      </form>
      {telegram.chatId ? <div class='chips'><ActionButton work={telegramTest}>Отправить пробное</ActionButton></div> : null}
    </section>
  )
}

import { useState } from 'preact/hooks'
import type { ScheduleProfile, SchedulesView, ScheduleWindow } from './api.ts'
import { clockAfter, DAY_NAMES, formatDaysRu, readClock } from './format.ts'
import { Icon } from './icons.tsx'
import { LABEL_MAX, labelProblem } from '../shared/label.ts'
import { formatClock } from '../shared/time.ts'
import { ListRow, RowMenu, SubmitButton, useApp, useBusy, useScreen } from './ui.tsx'

// @tag:schedule-profile

const NEW_WINDOW: Omit<ScheduleWindow, 'id'> = { name: '', days: 0b0011111, start: 8 * 60, end: 14 * 60 - 1, hard: true }

/** Manage.Schedules: the Schedule Windows, then which of them each Schedule Profile closes and which profile a new category gets. */
export function ManageSchedules () {
  const view = useScreen<SchedulesView>()
  const [opened, setOpened] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  return (
    <>
      <section class='list-head'>
        <div>
          <div class='muted small'>Когда категория закрыта</div>
          <h2>Расписания</h2>
        </div>
      </section>
      <section class='list rows'>
        {view.windows.map((window) => (
          <ListRow key={window.id} open={opened === window.id} toggle={() => setOpened(opened === window.id ? null : window.id)}
            menu={<WindowMenu window={window} />}
            expanded={<WindowForm window={window} close={() => setOpened(null)} />}>
            <WindowLine window={window} />
          </ListRow>
        ))}
        {adding
          ? <WindowForm window={null} close={() => setAdding(false)} />
          : <button type='button' class='list-row add-row act' onClick={() => setAdding(true)}><Icon name='plus' /> Расписание</button>}
      </section>
      <h2 class='section'>Профили категорий</h2>
      <ProfileTable />
      <p class='muted small'>
        Галочка — в это расписание категория с профилем закрыта. Профиль выбирают у категории в <a href='#/manage/categories'>Управление › Категории</a>;
        «по умолчанию» получает новая категория.
      </p>
    </>
  )
}

const windowTime = (window: Pick<ScheduleWindow, 'days' | 'start' | 'end'>): string =>
  `${formatDaysRu(window.days)} ${formatClock(window.start)}–${clockAfter(window.end)}`

function WindowLine ({ window }: { window: ScheduleWindow }) {
  return (
    <span class='grow'>
      <span class='name category'>{window.name} <span class='muted when'>· {windowTime(window)}</span></span>
      <span class='facts-line muted small'>
        {window.hard
          ? <span class='fact'><Icon name='lock' />Bonus Budget не пробивает</span>
          : <span class='fact'><Icon name='hourglass' />Bonus Budget пробивает</span>}
      </span>
    </span>
  )
}

const usedBy = (view: SchedulesView, windowId: string): ScheduleProfile[] => view.profiles.filter((profile) => !profile.wholeDay && profile.windowIds.includes(windowId))

/** Name, days, hours and the `hard` flag of a window, sent together — half-typed hours never reach the tablets. */
function WindowForm ({ window, close }: { window: ScheduleWindow | null, close: () => void }) {
  const { run } = useApp()
  const view = useScreen<SchedulesView>()
  const initial = window ?? { ...NEW_WINDOW, id: '' }
  const [name, setName] = useState(initial.name)
  const [days, setDays] = useState(initial.days)
  const [from, setFrom] = useState(formatClock(initial.start))
  const [to, setTo] = useState(clockAfter(initial.end))
  const [hard, setHard] = useState(initial.hard)
  const [phase, wrap] = useBusy()
  const startClock = readClock(from)
  const endClock = readClock(to)
  const start = (startClock ?? 0) % 1440
  const end = ((endClock ?? 0) + 1439) % 1440
  const problem = labelProblem(name) ?? (startClock === null || endClock === null
    ? 'Часы — как 21:30, от 00:00 до 24:00.'
    : days === 0 ? 'Отметьте хотя бы один день.' : start === (end + 1) % 1440 ? 'Начало и конец совпадают.' : null)
  const spec = { name: name.trim(), days, start, end, hard }
  const profiles = window ? usedBy(view, window.id).map((profile) => `«${profile.name}»`) : []
  return (
    <form class='row-body' onSubmit={(event) => {
      event.preventDefault()
      if (problem !== null) return
      void wrap(async () => {
        const ok = await run({
          key: `window-${initial.id}`,
          intent: 'schedule-window',
          body: { ...(window ? { window: window.id } : {}), ...spec },
          done: window ? `«${spec.name}»: ${windowTime(spec)}` : `Расписание «${spec.name}» создано`,
          undo: window ? () => ({ intent: 'schedule-window', body: { window: window.id, name: window.name, days: window.days, start: window.start, end: window.end, hard: window.hard } }) : undefined
        })
        if (ok) close()
      })
    }}>
      <div class='field'>
        <div class='field-label'><Icon name='pencil' />Имя</div>
        <div class='field-value'><input type='text' aria-label='Имя расписания' maxLength={LABEL_MAX} value={name} onInput={(event) => setName(event.currentTarget.value)} /></div>
      </div>
      <div class='field'>
        <div class='field-label'><Icon name='clock' />Дни</div>
        <div class='field-value'>
          <div class='chips days-pills'>
            {DAY_NAMES.map((day, index) => (
              <button type='button' key={day} aria-pressed={(days & (1 << index)) !== 0} onClick={() => setDays(days ^ (1 << index))}>{day}</button>
            ))}
          </div>
        </div>
      </div>
      <div class='field'>
        <div class='field-label'><Icon name='clock' />Часы</div>
        <div class='field-value'>
          <span class='hours'>
            <ClockInput label='С' value={from} set={setFrom} />
            –
            <ClockInput label='До' value={to} set={setTo} />
          </span>
          {start > end ? <p class='muted small'>Через полночь: закрыто с вечера до утра следующего дня.</p> : null}
        </div>
      </div>
      <div class='field'>
        <div class='field-label'><Icon name='hourglass' />Bonus Budget пробивает</div>
        <div class='field-value'>
          <label class='switch'>
            <span class='grow muted small'>{hard ? 'нет — добавленное время в эти часы не тратится, минуты пригодятся потом' : 'да — «+N» открывает категорию и в эти часы'}</span>
            <input type='checkbox' role='switch' checked={!hard} onChange={(event) => setHard(!event.currentTarget.checked)} />
          </label>
        </div>
      </div>
      {window
        ? (
          <div class='field'>
            <div class='field-label'><Icon name='apps' />Где действует</div>
            <div class='field-value muted small'>{profiles.length === 0 ? 'ни в одном профиле — отметьте в таблице ниже' : `${profiles.join(', ')} — галочки в таблице ниже`}</div>
          </div>
          )
        : null}
      <div class='chips'>
        <SubmitButton phase={phase} disabled={problem !== null}>{window ? 'Сохранить' : 'Создать'}</SubmitButton>
        <button type='button' class='link' onClick={close}>Отмена</button>
        {problem !== null && (name !== '' || startClock === null || endClock === null) ? <span class='error small'>{problem}</span> : null}
      </div>
    </form>
  )
}

/** Hours in 24-hour form whatever the browser's locale; on leaving the field what was typed is written as HH:MM. */
function ClockInput ({ label, value, set }: { label: string, value: string, set: (value: string) => void }) {
  return (
    <input type='text' inputMode='numeric' autocomplete='off' aria-label={label} placeholder='21:30' maxLength={5} size={5} value={value}
      onInput={(event) => set(event.currentTarget.value)}
      onBlur={() => { const minutes = readClock(value); if (minutes !== null) set(minutes === 1440 ? '24:00' : formatClock(minutes)) }} />
  )
}

function WindowMenu ({ window }: { window: ScheduleWindow }) {
  const { run } = useApp()
  const view = useScreen<SchedulesView>()
  const profiles = usedBy(view, window.id).map((profile) => `«${profile.name}»`)
  const effect = profiles.length === 0 ? 'Ни один профиль его не использует.' : `Из ${profiles.join(', ')} оно уйдёт, категории этих профилей в эти часы откроются.`
  const remove = () => {
    if (!confirm(`Удалить расписание «${window.name}»? ${effect}`)) return
    void run({ key: `window-remove-${window.id}`, intent: 'schedule-window-remove', body: { window: window.id }, done: `Расписание «${window.name}» удалено` })
  }
  return (
    <RowMenu title={window.name} subtitle={windowTime(window)}>
      <button type='button' class='item closer act' onClick={remove}><span><Icon name='trash' /> Удалить расписание</span></button>
      <p class='item-note muted small'>{effect}</p>
    </RowMenu>
  )
}

/** Schedule Profile × Schedule Window: a tick closes the profile's categories in that window; «весь день» closes them round the clock, the other ticks then go pale. */
function ProfileTable () {
  const { run, pending } = useApp()
  const view = useScreen<SchedulesView>()
  const titles = new Map(view.categories.map((category) => [category.id, category.title]))
  // Unsorted is not closed on purpose — it is what is left to sort, so it is not listed as one of a profile's categories
  const named = (profile: ScheduleProfile) => profile.categoryIds.filter((id) => id !== view.unsortedId).map((id) => titles.get(id) ?? id)
  const set = (profile: ScheduleProfile, windowIds: string[], wholeDay: boolean) => void run({
    key: `profile-${profile.id}`,
    intent: 'schedule-profile',
    body: { profile: profile.id, windows: windowIds, wholeDay },
    done: `«${profile.name}»: ${wholeDay ? 'закрыто круглые сутки' : windowIds.length === 0 ? 'никогда не закрыто' : `закрыто: ${view.windows.filter((w) => windowIds.includes(w.id)).map((w) => w.name).join(', ')}`}`,
    undo: () => ({ intent: 'schedule-profile', body: { profile: profile.id, windows: profile.windowIds, wholeDay: profile.wholeDay } })
  })
  const previousDefault = view.defaultProfileId
  return (
    <div class='card scroll'>
      <table class='profiles'>
        <thead>
          <tr>
            <th>Профиль</th>
            {view.windows.map((window) => <th key={window.id}>{window.name}</th>)}
            <th>весь день</th>
            <th>по умолч.</th>
          </tr>
        </thead>
        <tbody>
          {view.profiles.map((profile) => {
            const busy = pending?.key === `profile-${profile.id}`
            return (
              <tr key={profile.id}>
                <td>
                  <b>{profile.name}</b>
                  <div class='muted small'>{named(profile).join(', ') || 'нет категорий'}</div>
                </td>
                {view.windows.map((window) => (
                  <td key={window.id} class={profile.wholeDay ? 'pale' : ''} data-label={window.name}>
                    <input type='checkbox' aria-label={`${profile.name}: закрыто в «${window.name}»`} disabled={busy || profile.wholeDay}
                      checked={profile.wholeDay || profile.windowIds.includes(window.id)}
                      onChange={(event) => set(profile, event.currentTarget.checked ? [...profile.windowIds, window.id] : profile.windowIds.filter((id) => id !== window.id), false)} />
                  </td>
                ))}
                <td data-label='весь день'>
                  <input type='checkbox' aria-label={`${profile.name}: закрыто весь день`} disabled={busy} checked={profile.wholeDay}
                    onChange={(event) => set(profile, profile.windowIds, event.currentTarget.checked)} />
                </td>
                <td data-label='по умолчанию'>
                  <input type='radio' name='default-profile' aria-label={`${profile.name} — по умолчанию`} checked={profile.id === view.defaultProfileId}
                    onChange={() => void run({
                      key: 'default-profile',
                      intent: 'schedule-default',
                      body: { profile: profile.id },
                      done: `Новая категория получит профиль «${profile.name}»`,
                      undo: () => ({ intent: 'schedule-default', body: { profile: previousDefault } })
                    })} />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

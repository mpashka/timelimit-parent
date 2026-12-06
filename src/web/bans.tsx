import { useState } from 'preact/hooks'
import { SCHEDULE_SHAPE_HINT, type ScheduleKind, scheduleKind, scheduleWindow, WINDOW_NAMES } from '../shared/schedules.ts'
import { formatClock, localTime, parseClock, parseUntil } from '../shared/time.ts'
import type { Ban, BansView } from './api.ts'
import { ALL_DAYS, type BanSpec, banKey, banLabel, clockAfter, closedByBan, DAY_NAMES, formatUntil, HOUR_MS, liftStep, MINUTE_MAX } from './format.ts'
import { ActionButton, SubmitButton, Switch, useApp, useBusy, useScreen, type Work } from './ui.tsx'

// @tag:parent-console

const specOf = ({ days, start, end, hard }: BanSpec): BanSpec => ({ days, start, end, hard })

/** An undo addresses the ban by its place in the list, so it is looked up again in the fresh view. */
function indexOfBan (fresh: unknown, spec: BanSpec): number {
  const index = (fresh as BansView).bans.findIndex((ban) => banKey(ban) === banKey(spec))
  if (index < 0) throw new Error(`Запрет ${banLabel(spec)} уже изменился — отменять нечего`)
  return index
}

const WEEKDAYS = 0b0011111

// @tag:ban-schedule
const SCHEDULES: Record<ScheduleKind, { title: string, spec: BanSpec }> = {
  sleep: { title: WINDOW_NAMES.sleep, spec: { days: ALL_DAYS, start: 21 * 60, end: 7 * 60 - 1, hard: true } },
  study: { title: WINDOW_NAMES.study, spec: { days: WEEKDAYS, start: 8 * 60, end: 14 * 60 - 1, hard: true } }
}

export function Bans () {
  const view = useScreen<BansView>()
  const { now } = useApp()
  const [editing, setEditing] = useState<string | null>(null)
  const title = (id: string) => view.categories.find((c) => c.id === id)?.title ?? id
  const others = view.bans.some((ban) => !ban.kind)

  const lifted = view.child.disableLimitsUntil > now
  return (
    <>
      {lifted ? <LiftLimits /> : null}
      {(['sleep', 'study'] as const).map((kind) => (
        <Schedule key={kind} kind={kind} editing={editing === kind} onEdit={() => setEditing(kind)} onClose={() => setEditing(null)} />
      ))}
      <WeekScale />
      <details class='others' open={editing !== null && editing !== 'sleep' && editing !== 'study'}>
        <summary>Другие правила{others ? ` · ${view.bans.filter((ban) => !ban.kind).length}` : ''}</summary>
      <p class='muted small'>Запрет «с–до» по дням на выбранные категории. <b>Жёсткий</b> — доп. время не помогает, <b>мягкий</b> — «+N минут» его обходит. Накинуть время во время запрета — «+N» на экране «Сегодня».</p>
      {editing === 'new'
        ? <BanForm categories={view.categories} onClose={() => setEditing(null)} />
        : <button type='button' class='wide act' onClick={() => setEditing('new')}>Добавить запрет</button>}
      {others ? null : <p class='muted'>Других запретов нет.</p>}
      {view.bans.map((ban, index) => {
        if (ban.kind) return null
        const key = banKey(ban)
        return editing === key
          ? <BanForm key={key} categories={view.categories} ban={ban} index={index} onClose={() => setEditing(null)} />
          : <BanCard key={key} ban={ban} index={index} categories={view.categories} onEdit={() => setEditing(key)} />
      })}
      </details>
      {view.legacyBans.length > 0
        ? (
          <section class='card'>
            <h2>Из старой настройки приложения</h2>
            <p class='muted small'>Заблокированное время, заданное в приложении старым способом; веб-админка его показывает, но правится оно в приложении.</p>
            {view.legacyBans.map((ban) => <div key={banKey(ban)}>{banLabel(ban)} — {ban.categoryIds.map(title).join(', ')}</div>)}
          </section>
          )
        : null}
      {lifted ? null : <details class='others'><summary>Снять все ограничения на время</summary><LiftLimits /></details>}
    </>
  )
}

// @tag:lift-limits
function LiftLimits () {
  const view = useScreen<BansView>()
  const { now, child } = useApp()
  const tz = child.timeZone
  const until = view.child.disableLimitsUntil
  const lifted = until > now
  const [date, setDate] = useState('')
  const previous = lifted ? until : 0
  const allow = (to: number, key: string, done: string) => (): Work => ({
    key: `lift-${key}`,
    intent: 'allow',
    body: { until: to },
    done,
    undo: () => ({ intent: 'allow', body: { until: previous } })
  })
  const liftUntil = (to: number, key: string) => allow(to, key, `Все ограничения сняты ${formatUntil(to, now, tz)}`)
  const today = localTime(now, tz).dayOfEpoch
  const dateMin = new Date((today + 1) * 86400000).toISOString().slice(0, 10)
  const dateUntil = date === '' ? null : parseUntil(date, now, tz)

  if (lifted) {
    const step = liftStep(until, now)
    const stepLabel = step === HOUR_MS ? 'час' : 'сутки'
    return (
      <section class='card mode'>
        <div><b>Все ограничения сняты</b> {formatUntil(until, now, tz)}</div>
        <p class='muted small'>Лимиты, Сон, Учёба и другие запреты не действуют; настройки сохранены и вернутся сами.</p>
        <div class='row'>
          <div class='chips'>
            <ActionButton disabled={until - step <= now} work={liftUntil(until - step, 'minus')}>− {stepLabel}</ActionButton>
            <ActionButton work={liftUntil(until + step, 'plus')}>+ {stepLabel}</ActionButton>
          </div>
          <ActionButton class='primary' work={allow(0, 'off', 'Ограничения снова действуют')}>Вернуть</ActionButton>
        </div>
      </section>
    )
  }
  return (
    <>
      <p class='muted small'>Лимиты, Сон, Учёба и другие запреты перестанут действовать до выбранного срока, а настройки останутся и вернутся сами. «Закрыть всё» и фильтр сайтов продолжают действовать. Снять ограничения с одного планшета — в его меню на экране «Планшеты».</p>
      <div class='chips'>
        <ActionButton work={liftUntil(now + HOUR_MS, 'hour')}>Час</ActionButton>
        <ActionButton work={liftUntil(now + 24 * HOUR_MS, 'day')}>Сутки</ActionButton>
      </div>
      <div class='row'>
        <label>До даты <input type='date' min={dateMin} value={date} onInput={(event) => setDate(event.currentTarget.value)} /></label>
        <ActionButton disabled={dateUntil === null || dateUntil <= now} work={liftUntil(dateUntil ?? now, 'date')}>Снять</ActionButton>
      </div>
    </>
  )
}

type Wanted = BanSpec & { categories: string[] }

/**
 * One switch over every ban of its kind. Several differently shaped bans — each category with its own
 * end, as made by hand — show as the widest one plus the exceptions, and an edit makes them one.
 */
function Schedule ({ kind, editing, onEdit, onClose }: { kind: ScheduleKind, editing: boolean, onEdit: () => void, onClose: () => void }) {
  const view = useScreen<BansView>()
  const { now, child } = useApp()
  const tz = child.timeZone
  const { title, spec } = SCHEDULES[kind]
  const names = (ids: string[]) => ids.map((id) => view.categories.find((c) => c.id === id)?.title ?? id).join(', ')
  const bans = view.bans.filter((ban) => ban.kind === kind)
  const main = bans.reduce<Ban | undefined>((widest, ban) => widest && widest.categoryIds.length >= ban.categoryIds.length ? widest : ban, undefined)
  const exceptions = bans.filter((ban) => ban !== main)
  const on = main !== undefined
  const allCategories = [...new Set(bans.flatMap((ban) => ban.categoryIds))]
  const key = `schedule-${kind}`
  const previous: Wanted[] = bans.map((ban) => ({ ...specOf(ban), categories: ban.categoryIds }))
  const set = (wanted: Wanted[], done: string): Work => ({
    key,
    intent: 'schedule-set',
    body: { kind, bans: wanted },
    done,
    undo: () => ({ intent: 'schedule-set', body: { kind, bans: previous } })
  })
  const turnOn = set([{ ...spec, categories: view.scheduleDefaults[kind] }], `${title}: ${banLabel(spec)}`)

  if (editing) {
    return (
      <BanForm
        categories={view.categories}
        heading={title}
        initial={main ? { ...specOf(main), categoryIds: allCategories } : { ...spec, categoryIds: view.scheduleDefaults[kind] }}
        note={exceptions.length > 0 ? 'Сохранение задаст всем отмеченным категориям одно время.' : undefined}
        check={(wanted) => scheduleKind(wanted) === kind ? null : `Не похоже на ${title.toLowerCase()}: ${SCHEDULE_SHAPE_HINT[kind]}.`}
        toWork={(wanted, categories) => set([{ ...wanted, categories }], `${title}: ${banLabel(wanted)}`)}
        onClose={onClose}
      />
    )
  }

  const occurrence = on ? scheduleWindow(kind, bans, now, tz) : null
  const status = occurrence === null
    ? (on ? '' : 'выключен')
    : occurrence.start <= now ? `идёт ${formatUntil(occurrence.end, now, tz)}` : `начнётся ${whenLabel(occurrence.start, now, tz)}`
  const closed = closedByBan(allCategories, view.categories)
  const titles = (wanted: boolean) => view.categories.filter((category) => closed.has(category.id) === wanted).map((category) => category.title).join(', ')
  const toggleDay = (day: number): Work => {
    const days = main!.days ^ (1 << day)
    return set([{ ...specOf(main!), days, categories: allCategories }], `${title}: ${banLabel({ ...specOf(main!), days })}`)
  }

  return (
    <article class={`card schedule ${kind}`}>
      <div class='row'>
        <h2>{title} <span class='muted small'>{status}</span></h2>
        <span class='chips'>
          <Switch on={on} work={() => on ? set([], `${title} выключен`) : turnOn}>{on ? 'вкл' : 'выкл'}</Switch>
        </span>
      </div>
      {main
        ? (
          <>
            <div class='big-time'>с {formatClock(main.start)} до {clockAfter(main.end)}{main.hard ? '' : <span class='muted small'> · мягкий</span>}</div>
            <div class='chips days'>
              {DAY_NAMES.map((name, day) => (
                <ActionButton key={name} class={(main.days & (1 << day)) !== 0 ? 'primary day' : 'day'}
                  disabled={main.days === (1 << day)} work={() => toggleDay(day)}>{name}</ActionButton>
              ))}
            </div>
            <div class='small'><b>Закрывает: {titles(true)}</b></div>
            <div class='small'>Открыто: {titles(false) || 'ничего'} · <button type='button' class='link small act' onClick={onEdit}>изменить</button></div>
            {exceptions.map((ban) => (
              <div key={banKey(ban)} class='muted small'>{names(ban.categoryIds)}: {banLabel(ban)}{ban.hard ? '' : ', мягкий'}</div>
            ))}
          </>
          )
        : <div class='muted small'>Включить — {banLabel(spec)}, закроет: {names(view.scheduleDefaults[kind]) || 'категорий нет'} · <button type='button' class='link small act' onClick={onEdit}>изменить</button></div>}
    </article>
  )
}

/** «сегодня в 21:00», «завтра в 08:00», «в пт в 08:00». */
function whenLabel (timestamp: number, now: number, timeZone: string): string {
  const target = localTime(timestamp, timeZone)
  const today = localTime(now, timeZone).dayOfEpoch
  const clock = formatClock(target.minuteOfDay)
  if (target.dayOfEpoch === today) return `сегодня в ${clock}`
  if (target.dayOfEpoch === today + 1) return `завтра в ${clock}`
  return `в ${DAY_NAMES[target.dayOfWeek]} в ${clock}`
}

/** The week at a glance, only in a browser and only to look at: everything is changed on the cards above. */
function WeekScale () {
  const view = useScreen<BansView>()
  const { now, child } = useApp()
  const local = localTime(now, child.timeZone)
  const segments: Array<{ day: number, from: number, to: number, kind: ScheduleKind }> = []
  for (const ban of view.bans) {
    if (!ban.kind) continue
    for (let day = 0; day < 7; day++) {
      if ((ban.days & (1 << day)) === 0) continue
      if (ban.start <= ban.end) {
        segments.push({ day, from: ban.start, to: ban.end + 1, kind: ban.kind })
      } else {
        segments.push({ day, from: ban.start, to: 1440, kind: ban.kind })
        segments.push({ day: (day + 1) % 7, from: 0, to: ban.end + 1, kind: ban.kind })
      }
    }
  }
  const percent = (minute: number) => `${minute / 1440 * 100}%`
  return (
    <section class='card week-scale' aria-hidden='true'>
      <div class='row'><h2>Неделя {child.name}</h2><span class='muted small'><i class='swatch sleep' /> Сон <i class='swatch study' /> Учёба</span></div>
      <div class='scale-hours'>{[0, 3, 6, 9, 12, 15, 18, 21, 24].map((hour) => <span key={hour} style={{ left: percent(hour * 60) }}>{String(hour).padStart(2, '0')}</span>)}</div>
      {DAY_NAMES.map((name, day) => (
        <div class='scale-row' key={name}>
          <span class='muted small'>{name}</span>
          <div class='scale-track'>
            {segments.filter((item) => item.day === day).map((item, index) => (
              <i key={index} class={item.kind} style={{ left: percent(item.from), width: percent(item.to - item.from) }} />
            ))}
            {day === local.dayOfWeek ? <b class='now' style={{ left: percent(local.minuteOfDay) }} /> : null}
          </div>
        </div>
      ))}
      <p class='muted small'>Шкала только показывает; меняется всё на карточках выше.</p>
    </section>
  )
}

function BanCard ({ ban, index, categories, onEdit }: { ban: Ban, index: number, categories: BansView['categories'], onEdit: () => void }) {
  const { pending, run } = useApp()
  const label = banLabel(ban)
  const spec = specOf(ban)
  return (
    <article class='card'>
      <div class='row'>
        <h2>{label}</h2>
        <span class='chips'>
          <span class='chip'>{ban.hard ? 'жёсткий' : 'мягкий'}</span>
          {ban.activeNow ? <span class='chip warn'>действует</span> : null}
        </span>
      </div>
      <div class='checks'>
        {categories.map((category) => {
          const on = ban.categoryIds.includes(category.id)
          const key = `ban-${banKey(ban)}-${category.id}`
          const without = ban.categoryIds.filter((id) => id !== category.id)
          const toggle = (): Work => on
            ? {
                key,
                ...(without.length === 0
                  ? { intent: 'ban-remove', body: { index } }
                  : { intent: 'ban-replace', body: { index, ...spec, categories: without } }),
                done: `«${category.title}» убрано из запрета ${label}`,
                undo: () => ({ intent: 'ban-add', body: { categories: [category.id], ...spec } })
              }
            : {
                key,
                intent: 'ban-add',
                body: { categories: [category.id], ...spec },
                done: `«${category.title}» добавлено в запрет ${label}`,
                undo: (fresh) => {
                  const at = indexOfBan(fresh, spec)
                  const rest = (fresh as BansView).bans[at].categoryIds.filter((id) => id !== category.id)
                  return rest.length === 0
                    ? { intent: 'ban-remove', body: { index: at } }
                    : { intent: 'ban-replace', body: { index: at, ...spec, categories: rest } }
                }
              }
          return (
            <label key={category.id} class={`check ${pending?.key === key ? 'pressed' : ''}`}>
              <input type='checkbox' checked={on} disabled={pending?.key === key} onChange={(event) => {
                event.currentTarget.checked = on
                void run(toggle())
              }} />
              {category.title}
              {pending?.key === key && pending.waiting ? <span class='spinner' aria-hidden='true' /> : null}
            </label>
          )
        })}
      </div>
      <div class='chips'>
        <button type='button' class='act' onClick={onEdit}>Изменить</button>
        <ActionButton work={() => ({
          key: `ban-delete-${banKey(ban)}`,
          intent: 'ban-remove',
          body: { index },
          done: `Запрет ${label} удалён`,
          undo: () => ({ intent: 'ban-add', body: { categories: ban.categoryIds, ...spec } })
        })}>Удалить</ActionButton>
      </div>
    </article>
  )
}

function BanForm ({ categories, ban, index, initial, heading, note, check, toWork, onClose }: {
  categories: BansView['categories']
  ban?: Ban
  index?: number
  initial?: BanSpec & { categoryIds: string[] }
  heading?: string
  note?: string
  check?: (spec: BanSpec) => string | null
  toWork?: (spec: BanSpec, categoryIds: string[]) => Work
  onClose: () => void
}) {
  const { run } = useApp()
  const [phase, wrap] = useBusy()
  const start = initial ?? ban
  const [from, setFrom] = useState(formatClock(start?.start ?? 21 * 60))
  const [to, setTo] = useState(start ? clockAfter(start.end).replace('24:00', '00:00') : '07:00')
  const [days, setDays] = useState(start?.days ?? ALL_DAYS)
  const [hard, setHard] = useState(start?.hard ?? true)
  const [selected, setSelected] = useState<string[]>(start?.categoryIds ?? categories.filter((c) => !categories.some((p) => p.id === c.parentId)).map((c) => c.id))
  const specNow = (): BanSpec => ({ days, start: parseClock(from) % 1440, end: (parseClock(to) + MINUTE_MAX) % 1440, hard })
  const problem = days === 0
    ? 'Отметьте хотя бы один день.'
    : selected.length === 0 ? 'Отметьте хотя бы одну категорию.' : check?.(specNow()) ?? null

  const submit = (event: Event) => {
    event.preventDefault()
    if (problem) return
    const spec = specNow()
    const done = `Запрет ${banLabel(spec)} ${ban ? 'сохранён' : 'добавлен'}`
    const work: Work = toWork
      ? toWork(spec, selected)
      : ban && index !== undefined
        ? {
            key: 'ban-form',
            intent: 'ban-replace',
            body: { index, ...spec, categories: selected },
            done,
            undo: (fresh) => ({ intent: 'ban-replace', body: { index: indexOfBan(fresh, spec), ...specOf(ban), categories: ban.categoryIds } })
          }
        : {
            key: 'ban-form',
            intent: 'ban-add',
            body: { categories: selected, ...spec },
            done,
            undo: (fresh) => ({ intent: 'ban-remove', body: { index: indexOfBan(fresh, spec) } })
          }
    void wrap(async () => { if (await run(work)) onClose() })
  }

  return (
    <form class='card form' onSubmit={submit}>
      {heading ? <h2>{heading}</h2> : null}
      <div class='row'>
        <label>С <input type='time' required value={from} onInput={(e) => setFrom(e.currentTarget.value)} /></label>
        <label>до <input type='time' required value={to} onInput={(e) => setTo(e.currentTarget.value)} /></label>
      </div>
      <p class='muted small'>Если «до» раньше «с», запрет идёт через полночь; дни — те, в которые он начинается.</p>
      <div class='chips' role='group' aria-label='Дни'>
        {DAY_NAMES.map((name, i) => (
          <button type='button' key={name} class='day' aria-pressed={(days & (1 << i)) !== 0} onClick={() => setDays(days ^ (1 << i))}>{name}</button>
        ))}
        <button type='button' class='link' onClick={() => setDays(WEEKDAYS)}>будни</button>
        <button type='button' class='link' onClick={() => setDays(ALL_DAYS)}>все</button>
      </div>
      <div class='checks'>
        {categories.map((category) => (
          <label key={category.id} class='check'>
            <input type='checkbox' checked={selected.includes(category.id)} onChange={(e) => setSelected(e.currentTarget.checked ? [...selected, category.id] : selected.filter((id) => id !== category.id))} />
            {category.title}
          </label>
        ))}
      </div>
      <label class='check'><input type='checkbox' checked={hard} onChange={(e) => setHard(e.currentTarget.checked)} />Жёсткий: доп. время не помогает</label>
      {note ? <p class='muted small'>{note}</p> : null}
      {problem ? <p class='error'>{problem}</p> : null}
      <div class='chips'>
        <SubmitButton phase={phase} disabled={problem !== null}>Сохранить</SubmitButton>
        <button type='button' onClick={onClose}>Отмена</button>
      </div>
    </form>
  )
}

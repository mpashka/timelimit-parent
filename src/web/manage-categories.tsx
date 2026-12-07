import { type ComponentChildren, Fragment } from 'preact'
import { useState } from 'preact/hooks'
import type { CategoriesView, ManagedCategory, ScheduleProfile } from './api.ts'
import { AppIcon } from './apps.tsx'
import { ALL_DAYS, banLabel, formatDaysRu, formatDuration } from './format.ts'
import { Icon } from './icons.tsx'
import { LABEL_MAX, labelProblem } from '../shared/label.ts'
import { ActionButton, ListRow, RowMenu, SubmitButton, Switch, useApp, useBusy, useScreen, type Work } from './ui.tsx'

// @tag:schedule-profile @tag:category-limits

const MINUTE = 60000
const DAILY_STEP = 15
const WEEKLY_STEP = 60
const WEEKLY_FIRST = 7 * 60
const WEEKDAYS = 0b0011111
const WEEKEND = 0b1100000
const APPS_SHOWN = 3

/** Manage.Categories: the tree with what each category is set to; a tap opens its settings in place, ⋮ holds what is done to it as a whole. */
export function ManageCategories () {
  const view = useScreen<CategoriesView>()
  const [opened, setOpened] = useState<string[]>([])
  const [adding, setAdding] = useState<{ parentId: string | null } | null>(null)
  const toggle = (id: string) => () => setOpened(opened.includes(id) ? opened.filter((item) => item !== id) : [...opened, id])
  const lastOfSiblings = (category: ManagedCategory) => view.categories.filter((item) => item.parentId === category.parentId).at(-1)?.id === category.id
  return (
    <>
      <section class='list-head'>
        <div>
          <div class='muted small'>Категории · {view.categories.length}</div>
          <h2>Как устроены категории</h2>
        </div>
        <a href='#/view/categories'>Время ›</a>
      </section>
      <section class='list rows'>
        {view.categories.map((category) => (
          <Fragment key={category.id}>
            <ListRow depth={category.depth} last={lastOfSiblings(category)} open={opened.includes(category.id)} toggle={toggle(category.id)}
              menu={<CategoryMenu category={category} addSubcategory={() => setAdding({ parentId: category.id })} />}
              expanded={<CategorySettings category={category} />}>
              <CategoryLine category={category} />
            </ListRow>
            {adding?.parentId === category.id ? <NewCategory parent={category} close={() => setAdding(null)} /> : null}
          </Fragment>
        ))}
        {adding?.parentId === null
          ? <NewCategory parent={null} close={() => setAdding(null)} />
          : <button type='button' class='list-row add-row act' onClick={() => setAdding({ parentId: null })}><Icon name='plus' /> Категория</button>}
      </section>
    </>
  )
}

const profileById = (view: CategoriesView, id: string | null): ScheduleProfile | undefined => view.profiles.find((profile) => profile.id === id)

function budgetText (category: ManagedCategory): string {
  const daily = category.dailyLimits.length === 0
    ? 'без лимита'
    : category.dailyLimits.map((limit) => `${formatDuration(limit.minutes * MINUTE)} ${limit.days === ALL_DAYS ? 'в день' : formatDaysRu(limit.days)}`).join(', ')
  return category.weeklyMinutes === null ? daily : `${daily} · ${formatDuration(category.weeklyMinutes * MINUTE)} в неделю`
}

/**
 * Collapsed: the name, then the Daily and Weekly Budget behind the hourglass and the Schedule Profile behind the clock — no numbers of today.
 * Unsorted holding apps says so instead of its profile: it is what is left to sort, not what was closed on purpose.
 */
function CategoryLine ({ category }: { category: ManagedCategory }) {
  const view = useScreen<CategoriesView>()
  const profile = profileById(view, category.profile.profileId)
  const toSort = category.id === view.unsortedId && category.apps.length > 0
  return (
    <span class='grow'>
      <span class='name category'>{category.title}</span>
      <span class='facts-line muted small'>
        <span class={category.dailyLimits.length === 0 && category.weeklyMinutes === null ? 'fact none' : 'fact'}><Icon name='hourglass' />{budgetText(category)}</span>
        {toSort
          ? <span class='fact to-sort'><Icon name='apps' />надо рассортировать: {category.apps.length}</span>
          : profile?.wholeDay
            ? <span class='fact closed'><Icon name='lock' />{profile.name}</span>
            : <span class='fact'><Icon name='clock' />{profile?.name ?? 'свой набор'}</span>}
      </span>
    </span>
  )
}

/** Inside an open category: its name, Daily and Weekly Budget, Schedule Profile, visibility and apps — every change goes out at once. */
function CategorySettings ({ category }: { category: ManagedCategory }) {
  return (
    <div class='row-body' style={{ '--depth': category.depth }}>
      <NameField category={category} />
      <DailyBudget category={category} />
      <WeeklyBudget category={category} />
      <ProfileField category={category} />
      {/* @tag:app-hidden */}
      <div class='field'>
        <Switch on={category.hidden} work={() => ({
          key: `hide-${category.id}`,
          intent: 'category-hide',
          body: { category: category.id, hidden: !category.hidden },
          done: `«${category.title}»: ${category.hidden ? 'приложения снова видны' : 'приложения скрыты'} у ребёнка`,
          undo: () => ({ intent: 'category-hide', body: { category: category.id, hidden: category.hidden } })
        })}>
          Скрыть у ребёнка<span class='muted small'>все приложения категории и её подкатегорий, пока родитель не вернёт</span>
        </Switch>
      </div>
      <AppsField category={category} />
    </div>
  )
}

function Field ({ icon, label, children }: { icon: 'pencil' | 'hourglass' | 'clock' | 'apps', label: string, children: ComponentChildren }) {
  return (
    <div class='field'>
      <div class='field-label'><Icon name={icon} />{label}</div>
      <div class='field-value'>{children}</div>
    </div>
  )
}

/** The title is the parent's own words — whatever language, emoji included; the tablet shows it as typed. */
function NameField ({ category }: { category: ManagedCategory }) {
  const { run } = useApp()
  const [draft, setDraft] = useState(category.title)
  const [phase, wrap] = useBusy()
  const problem = labelProblem(draft)
  const changed = draft.trim() !== category.title
  return (
    <Field icon='pencil' label='Имя'>
      <form class='inline-form' onSubmit={(event) => {
        event.preventDefault()
        if (problem !== null || !changed) return
        const title = draft.trim()
        void wrap(async () => {
          await run({
            key: `rename-${category.id}`,
            intent: 'category-rename',
            body: { category: category.id, title },
            done: `Категория теперь «${title}»`,
            undo: () => ({ intent: 'category-rename', body: { category: category.id, title: category.title } })
          })
        })
      }}>
        <input type='text' aria-label='Имя категории' maxLength={LABEL_MAX} value={draft} onInput={(event) => setDraft(event.currentTarget.value)} />
        {changed ? <SubmitButton phase={phase} disabled={problem !== null}>Сохранить</SubmitButton> : null}
      </form>
      {changed && problem !== null ? <div class='error small'>{problem}</div> : null}
    </Field>
  )
}

/** One more or one less step; below one step the limit is off. */
const stepped = (minutes: number | null, step: number, up: boolean): number | null => {
  if (minutes === null) return up ? step : null
  const next = up ? Math.floor(minutes / step) * step + step : Math.ceil(minutes / step) * step - step
  return next > 0 ? next : null
}

function Stepper ({ value, step, label, work }: { value: number | null, step: number, label: string, work: (minutes: number | null) => () => Work }) {
  return (
    <span class='stepper'>
      <ActionButton disabled={value === null} work={work(stepped(value, step, false))}><span aria-label={`Меньше: ${label}`}>−</span></ActionButton>
      <output>{value === null ? 'нет' : formatDuration(value * MINUTE)}</output>
      <ActionButton work={work(stepped(value, step, true))}><span aria-label={`Больше: ${label}`}>+</span></ActionButton>
    </span>
  )
}

type DaysMode = 'same' | 'split' | 'other'

/** The Daily Budget of the days of `mask`: the smallest limit among the rules that touch them. */
const dailyOn = (category: ManagedCategory, mask: number): number | null => {
  const touching = category.dailyLimits.filter((limit) => (limit.days & mask) !== 0)
  return touching.length === 0 ? null : Math.min(...touching.map((limit) => limit.minutes))
}

function daysModeOf (category: ManagedCategory): DaysMode {
  const masks = category.dailyLimits.map((limit) => limit.days)
  if (masks.every((mask) => mask === ALL_DAYS)) return 'same'
  return masks.every((mask) => mask === WEEKDAYS || mask === WEEKEND) ? 'split' : 'other'
}

/** Daily Budget: one value for every day, or weekdays and the weekend apart; days set otherwise in the Android app keep their own rows. */
function DailyBudget ({ category }: { category: ManagedCategory }) {
  const { run } = useApp()
  const view = useScreen<CategoriesView>()
  const [mode, setMode] = useState<DaysMode>(daysModeOf(category))
  const rows = mode === 'same'
    ? [{ days: ALL_DAYS, label: 'каждый день' }]
    : mode === 'split'
      ? [{ days: WEEKDAYS, label: 'пн–пт' }, { days: WEEKEND, label: 'сб–вс' }]
      : category.dailyLimits.map((limit) => ({ days: limit.days, label: formatDaysRu(limit.days) }))
  // ponytail: undo puts back one value for the days pressed; days whose rule was split by the press come back as their own rule
  const change = (days: number) => (minutes: number | null) => () => ({
    key: `limit-${category.id}-${days}-${minutes}`,
    intent: 'limit-set',
    body: { category: category.id, minutes, days },
    done: minutes === null ? `«${category.title}»: без дневного лимита` : `«${category.title}»: ${formatDuration(minutes * MINUTE)} в день`,
    undo: () => ({ intent: 'limit-set', body: { category: category.id, minutes: dailyOn(category, days), days } })
  })
  const chooseMode = (next: DaysMode) => {
    setMode(next)
    if (next !== 'same' || category.dailyLimits.length === 0) return
    const minutes = dailyOn(category, ALL_DAYS)
    void run({ key: `limit-${category.id}-same`, intent: 'limit-set', body: { category: category.id, minutes, days: ALL_DAYS }, done: `«${category.title}»: одинаково каждый день` })
  }
  const parent = view.categories.find((item) => item.id === category.parentId)
  return (
    <Field icon='hourglass' label='Лимит в день'>
      <div class='budget-rows'>
        {rows.map((row) => (
          <div class='budget-row' key={row.days}>
            {rows.length > 1 ? <span class='muted small days'>{row.label}</span> : null}
            <Stepper value={dailyOn(category, row.days)} step={DAILY_STEP} label={`лимит ${row.label}`} work={change(row.days)} />
          </div>
        ))}
        <select aria-label='Дни лимита' value={mode} onChange={(event) => chooseMode(event.currentTarget.value as DaysMode)}>
          <option value='same'>одинаково каждый день</option>
          <option value='split'>будни и выходные</option>
          {mode === 'other' ? <option value='other' disabled>свои дни — из приложения</option> : null}
        </select>
      </div>
      {parent && parent.dailyLimits.length > 0
        ? <p class='muted small'>Время «{category.title}» идёт и в лимит «{parent.title}» — {budgetText({ ...parent, weeklyMinutes: null })}.</p>
        : null}
    </Field>
  )
}

function WeeklyBudget ({ category }: { category: ManagedCategory }) {
  const minutes = category.weeklyMinutes
  const change = (next: number | null) => () => ({
    key: `week-${category.id}-${next}`,
    intent: 'weekly-limit-set',
    body: { category: category.id, minutes: next },
    done: next === null ? `«${category.title}»: без недельного лимита` : `«${category.title}»: ${formatDuration(next * MINUTE)} в неделю`,
    undo: () => ({ intent: 'weekly-limit-set', body: { category: category.id, minutes } })
  })
  return (
    <Field icon='hourglass' label='Лимит в неделю'>
      <div class='budget-row'>
        <Switch on={minutes !== null} work={change(minutes === null ? WEEKLY_FIRST : null)}><span class='muted small'>{minutes === null ? 'нет' : 'есть'}</span></Switch>
        {minutes !== null ? <Stepper value={minutes} step={WEEKLY_STEP} label='лимит в неделю' work={change} /> : null}
      </div>
      <p class='muted small'>Неделя — с понедельника.</p>
    </Field>
  )
}

/** «закрыта: Сон, Учёба» — the windows by their Window Name. */
export function profileClosesText (view: Pick<CategoriesView, 'windows'>, profile: Pick<ScheduleProfile, 'windowIds' | 'wholeDay'>): string {
  if (profile.wholeDay) return 'закрыта круглые сутки'
  const names = view.windows.filter((window) => profile.windowIds.includes(window.id)).map((window) => window.name)
  return names.length === 0 ? 'никогда не закрыта' : `закрыта: ${names.join(', ')}`
}

/** Schedule Profile: one choice; a subcategory sees its parent's and cannot pick a softer one. */
function ProfileField ({ category }: { category: ManagedCategory }) {
  const { run, pending } = useApp()
  const view = useScreen<CategoriesView>()
  const parent = view.categories.find((item) => item.id === category.parentId)
  const parentProfile = profileById(view, parent?.profile.profileId ?? null)
  const current = profileById(view, category.profile.profileId)
  const custom = category.profile.kind === 'custom'
  const key = `profile-${category.id}`
  const previous = category.profile.kind === 'inherit' ? null : category.profile.profileId
  const choose = (profileId: string) => {
    const chosen = profileById(view, profileId)!
    void run({
      key,
      intent: 'category-profile',
      body: { category: category.id, profile: profileId },
      done: `«${category.title}»: профиль «${chosen.name}»`,
      undo: custom ? undefined : () => ({ intent: 'category-profile', body: { category: category.id, profile: previous } })
    })
  }
  const note = (profile: ScheduleProfile): string => {
    if (parentProfile && profile.id === parentProfile.id) return ` — как у ${parent!.title}`
    if (parentProfile && !profile.covers.includes(parentProfile.id)) return ` — мягче ${parent!.title}`
    return profile.wholeDay ? ' — круглые сутки' : ''
  }
  return (
    <Field icon='clock' label='Профиль'>
      <div class='budget-row'>
        <select aria-label='Профиль' value={custom ? '' : current?.id} disabled={pending?.key === key} onChange={(event) => choose(event.currentTarget.value)}>
          {custom ? <option value='' disabled>свой набор</option> : null}
          {view.profiles.map((profile) => (
            <option key={profile.id} value={profile.id} disabled={parentProfile !== undefined && !profile.covers.includes(parentProfile.id)}>
              {profile.name}{note(profile)}
            </option>
          ))}
        </select>
        <span class='muted small'>{custom ? category.profile.bans.map(banLabel).join('; ') : current ? profileClosesText(view, current) : ''}</span>
      </div>
      <p class='muted small'>
        {custom ? 'Правила заданы не профилем — их сохраним, пока не выберете профиль. ' : null}
        {parent && parentProfile ? `У «${parent.title}» — «${parentProfile.name}»: мягче подкатегории выбрать нельзя. ` : null}
        Что закрыто в каждом профиле — <a href='#/manage/schedules'>Управление › Расписания ›</a>
      </p>
    </Field>
  )
}

function AppsField ({ category }: { category: ManagedCategory }) {
  const [all, setAll] = useState(false)
  const shown = all ? category.apps : category.apps.slice(0, APPS_SHOWN)
  return (
    <Field icon='apps' label={`Состав · ${category.apps.length}`}>
      <div class='chips'>
        {shown.map((app) => <span class='chip app-chip' key={app.packageName}><AppIcon app={app} />{app.title}</span>)}
        {!all && category.apps.length > APPS_SHOWN ? <button type='button' class='link' onClick={() => setAll(true)}>Ещё {category.apps.length - APPS_SHOWN} · показать</button> : null}
      </div>
      <p class='muted small'>Переложить приложение — в его раскрытии в <a href='#/manage/apps'>Управление › Приложения</a>.</p>
    </Field>
  )
}

/** Context menu of a category: what is done to it as a whole — move, add a subcategory, delete; its time is in View. */
function CategoryMenu ({ category, addSubcategory }: { category: ManagedCategory, addSubcategory: () => void }) {
  const { run } = useApp()
  const view = useScreen<CategoriesView>()
  const [moving, setMoving] = useState(false)
  const subtree = new Set([category.id])
  for (const item of view.categories) if (item.parentId !== null && subtree.has(item.parentId)) subtree.add(item.id)
  const parent = view.categories.find((item) => item.id === category.parentId)
  const unsorted = view.categories.find((item) => item.id === view.unsortedId)
  const hasSubcategories = subtree.size > 1
  const move = (parentId: string, title: string) => () => ({
    key: `move-${category.id}`,
    intent: 'category-move',
    body: { category: category.id, parent: parentId },
    done: `«${category.title}» теперь ${parentId === '' ? 'сама по себе' : `в «${title}»`}`,
    undo: () => ({ intent: 'category-move', body: { category: category.id, parent: category.parentId ?? '' } })
  })
  const remove = () => {
    if (!confirm(`Удалить категорию «${category.title}»?`)) return
    void run({ key: `remove-${category.id}`, intent: 'category-remove', body: { category: category.id }, done: `Категория «${category.title}» удалена` })
  }
  const removeNote = category.id === view.unsortedId
    ? 'Сюда попадают новые приложения — удалить нельзя.'
    : hasSubcategories
      ? 'Сначала перенесите или удалите подкатегории.'
      : `Приложения «${category.title}» уйдут в «${parent?.title ?? unsorted?.title ?? 'без категории'}».`
  return (
    <RowMenu title={category.title}>
      <span class='keep-open'>
        <button type='button' class='item' aria-expanded={moving} onClick={() => setMoving(!moving)}><span><Icon name='folder' /> Переместить</span>{moving ? '▾' : '›'}</button>
      </span>
      {moving
        ? (
          <div class='submenu'>
            {category.parentId !== null ? <ActionButton class='item' work={move('', '')}><span>В корень</span></ActionButton> : null}
            {view.categories.filter((item) => !subtree.has(item.id) && item.id !== category.parentId).map((item) => (
              <ActionButton key={item.id} class='item' work={move(item.id, item.title)}><span>{'  '.repeat(item.depth)}в «{item.title}»</span></ActionButton>
            ))}
          </div>
          )
        : null}
      <button type='button' class='item' onClick={addSubcategory}><span><Icon name='plus' /> Подкатегория</span></button>
      <hr />
      <a class='item' href='#/view/categories'><span><Icon name='eye' /> Время</span>›</a>
      <hr />
      <button type='button' class='item closer act' disabled={hasSubcategories || category.id === view.unsortedId} onClick={remove}>
        <span><Icon name='trash' /> Удалить категорию</span>
      </button>
      <p class='item-note muted small'>{removeNote}</p>
    </RowMenu>
  )
}

/** «+ Категория» and «Подкатегория»: a name, and the new category is there — a root one with the default profile, a subcategory like its parent. */
function NewCategory ({ parent, close }: { parent: ManagedCategory | null, close: () => void }) {
  const { run } = useApp()
  const view = useScreen<CategoriesView>()
  const [title, setTitle] = useState('')
  const [phase, wrap] = useBusy()
  const problem = labelProblem(title)
  const profile = profileById(view, view.defaultProfileId)
  return (
    <form class='list-row new-row' style={{ '--depth': parent === null ? 0 : parent.depth + 1 }} onSubmit={(event) => {
      event.preventDefault()
      if (problem !== null) return
      void wrap(async () => {
        const ok = await run({ key: 'category-add', intent: 'category-add', body: { title: title.trim(), parent: parent?.id }, done: `Категория «${title.trim()}» создана` })
        if (ok) close()
      })
    }}>
      <input type='text' autoFocus aria-label={parent ? `Подкатегория «${parent.title}»` : 'Новая категория'} placeholder={parent ? `Подкатегория «${parent.title}»` : 'Новая категория'}
        maxLength={LABEL_MAX} value={title} onInput={(event) => setTitle(event.currentTarget.value)} />
      <SubmitButton phase={phase} disabled={problem !== null}>Создать</SubmitButton>
      <button type='button' class='link' onClick={close}>Отмена</button>
      <span class='muted small hint'>{parent ? `закрыта, как «${parent.title}»` : profile ? `профиль «${profile.name}» — по умолчанию` : ''}</span>
    </form>
  )
}

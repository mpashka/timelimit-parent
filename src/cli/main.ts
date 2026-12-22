#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { TimelimitApi, TOKEN_LIFETIME_MS } from '../core/api.ts'
import { STATS_DAYS, usageDays } from '../core/apps.ts'
import { addBanActions, readBans, removeBanActions } from '../core/bans.ts'
import { exportChild, overlayConfigs, planImport, type PortableConfig } from '../core/config.ts'
import { ParentConsoleError } from '../core/errors.ts'
import { DEVICE_FLAGS, findDeviceFlag, isFlagIneffective, NOT_DEVICE_OWNER } from '../shared/device-flags.ts'
import {
  addChild, allowCategoryUntil, allowChildUntil, grantExtraTime, limitApp, lockChild, moveApp, renameCategory, renameDevice, revokeExtraTime, setDailyLimit, setUrlFilter, setWeeklyLimit, unlockChild
} from '../core/operations.ts'
import { childOverview, findCategory, findChild, findDevice, usageHistory } from '../core/overview.ts'
import { ALL_DAYS, APP_ICONS_API_LEVEL, CATEGORY_HIDDEN, type ParentAction } from '../core/protocol.ts'
import { setAppAllowance } from '../core/requests.ts'
import { SyncClient } from '../core/session.ts'
import { applySettings, getSettingsApplyStatus, restoreSettings } from '../core/settings-apply.ts'
import { childCategories, parents, type FamilyState } from '../core/state.ts'
import { formatClock, formatDays, parseClock, parseDays, parseDurationMinutes, parseUntil } from '../shared/time.ts'
import {
  configPath, FileStorage, ownDeviceId, readConfig, readDeviceToken, serverUrl, TOKEN_KEY, writeConfig
} from './environment.ts'
import { formatActions, formatOverview, hours, localDateTime, table } from './format.ts'
import { requestAnswerActions, requestRows } from './requests.ts'

const usage = `timelimit-parent — parent console for a TimeLimit server

usage: timelimit-parent <command> [args] [--json] [--server URL] [--dry-run]

  login [--mail M] [--device-name N]      sign in with a mail code, print the device token
  device list                             devices of the family and who uses them
  device add                              code of five words for connecting a new device
  device assign <device> <user|none>      who uses the device (a child or a parent); "none" frees it again
  device ignore-manipulation <device>     forget the device's past manipulation warnings
  device flags <device> [name=on|off]...  experimental flags of the device; without changes lists them
  device launcher <device> [<package>|-]  home screen the launcher flag pins; - clears it, no argument prints it
  device rename <device> <new name>       the tablet's own words, any language and emoji
  device remove <device>                  remove the device from the family; its app loses the connection
  status [child]                          time used/left, bans, loopholes
  usage [child] [--days N]                used time per category per day
  grant <category> <minutes>|off         extra time for today; off takes today's extra time away
  allow <category>|--all <duration|HH:MM|off>   switch limits off for a while
  lock [child] [--until DUR|HH:MM] [--off]      block all root categories now
  lock [child] --only <package>@<device>,... [--only-url a,b]
                                          only these apps and sites stay open; prints a settingsStamp
  applied <settingsStamp>                 do all devices of the child hold these settings (superseded: later ones replaced them)
  lock --off --restore <settingsStamp>    give back what these settings changed, unless a parent changed it since
  ban list [child]
  ban add --days mo-fr --from 21:00 --to 07:00 (--categories a,b | --all-categories) [--soft]
  ban rm <number> [--categories a,b]
  limit set <category> <minutes|off> [--days mo-fr | --week]   --week: one limit for the whole week
  limit app <package> <minutes> [--title T] [--days D]
  app move <package> <category|none>
  app allowance <package> off           take back the permission for one app given by a parent
  app hide <package> [off]                hide the app on the child's tablets; off shows it again
  request list [child]                    waiting and today's requests of the child
  request answer <id> app|category <15m|30m|1h|day> [--word W]   allow; day = until Sleep begins
  request deny <id> [--word W]
  category rename <category> <new title>  the parent's own words, any language and emoji
  category hide <category> [off]          hide all apps of the category and its subcategories; off shows them again
  child add <name> [--time-zone TZ]       a new child with the default categories
  child remove <name>                     remove the child with its categories, rules and used time
  child relax <name> on|off               limited apps work on every device of the child, not only the current one
  filter show [child] | filter set [--allow a,b] [--block c,d] | filter off
  export [child] [--out FILE]
  import <file> [--new-child NAME --time-zone TZ] [--replace]
  template list | template show <name>... | template apply <name>... [--replace]

  --child NAME selects the child for commands without a child argument (needed with several children).
  Mutating commands send immediately; --dry-run prints the actions instead.
  Token: TIMELIMIT_DEVICE_TOKEN or "tokenCommand" in ${configPath()}.`

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: 'boolean' },
    server: { type: 'string' },
    'dry-run': { type: 'boolean' },
    child: { type: 'string' },
    days: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    soft: { type: 'boolean' },
    categories: { type: 'string' },
    'all-categories': { type: 'boolean' },
    all: { type: 'boolean' },
    until: { type: 'string' },
    off: { type: 'boolean' },
    only: { type: 'string' },
    'only-url': { type: 'string' },
    restore: { type: 'string' },
    week: { type: 'boolean' },
    title: { type: 'string' },
    allow: { type: 'string' },
    block: { type: 'string' },
    out: { type: 'string' },
    'new-child': { type: 'string' },
    'time-zone': { type: 'string' },
    replace: { type: 'boolean' },
    mail: { type: 'string' },
    'device-name': { type: 'string' },
    'google-id-token': { type: 'string' },
    word: { type: 'string' },
    help: { type: 'boolean', short: 'h' }
  }
})

const print = (human: string, json: unknown) => console.log(options.json ? JSON.stringify(json, null, 2) : human)
const list = (value: string | undefined): string[] => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean)

/** No argument switches it on, "off" switches it off. */
function onOrOff (value: string | undefined, use: string): boolean {
  if (value === undefined) return true
  if (value === 'off') return false
  throw new ParentConsoleError(`expected off or nothing, got "${value}"`, `use ${use}`)
}

function need (value: string | undefined, what: string): string {
  if (!value) throw new ParentConsoleError(`missing ${what}`, 'see `timelimit-parent --help`')
  return value
}

const config = readConfig()
const api = new TimelimitApi({ serverUrl: serverUrl(config, options.server) })

const stateStorage = () => new FileStorage(`${new URL(api.serverUrl).host}-${ownDeviceId(config) ?? 'default'}`)

function openSession (): SyncClient {
  return new SyncClient({
    api,
    subject: { kind: 'device', authToken: readDeviceToken(config), deviceId: ownDeviceId(config) },
    storage: stateStorage()
  })
}

async function apply (session: SyncClient, actions: ParentAction[], warnings: string[] = []): Promise<void> {
  for (const warning of warnings) console.error(`warning: ${warning}`)
  if (options['dry-run'] || actions.length === 0) {
    print(formatActions(actions), { dryRun: Boolean(options['dry-run']), actions, warnings })
    return
  }
  const { pushed } = await session.push(actions)
  print(`applied ${pushed} action(s)`, { applied: pushed, actions, warnings })
}

const templateDirectory = new URL('../../templates/', import.meta.url)

function loadTemplate (name: string): PortableConfig {
  const path = name.endsWith('.json') ? name : new URL(`${name}.json`, templateDirectory)
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PortableConfig
  } catch (ex) {
    throw new ParentConsoleError(`cannot load template "${name}": ${(ex as Error).message}`, 'see `template list`')
  }
}

const templateNames = () => readdirSync(templateDirectory).filter((f) => f.endsWith('.json')).map((f) => basename(f, '.json')).sort()

async function login (): Promise<void> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    let mailAuthToken: string
    if (options['google-id-token']) {
      mailAuthToken = await api.signInByGoogle({ idToken: options['google-id-token'], locale: 'ru' })
    } else {
      const mail = options.mail ?? await prompt.question('parent mail: ')
      const mailLoginToken = await api.sendMailLoginCode({ mail: mail.trim(), locale: 'ru' })
      const code = await prompt.question(`code sent to ${mail.trim()}, enter it: `)
      mailAuthToken = await api.signInByMailCode({ mailLoginToken, receivedCode: code.trim() })
    }
    const deviceName = options['device-name'] ?? `timelimit-parent@${hostname()}`
    const result = await api.signInIntoFamily({ mailAuthToken, deviceName })
    writeConfig({ ...config, serverUrl: api.serverUrl, ownDeviceId: result.ownDeviceId })
    const instructions = [
      `signed in as parent device "${deviceName}" (${result.ownDeviceId}); ${configPath()} now has serverUrl and ownDeviceId`,
      '',
      'The device token below is a secret and is NOT saved. Store it encrypted (password manager, ansible-vault, pass),',
      `then set "tokenCommand" in ${configPath()} to a command printing the bare token or a YAML line "${TOKEN_KEY}: <token>",`,
      'or pass it for one shell as TIMELIMIT_DEVICE_TOKEN.',
      '',
      result.deviceAuthToken
    ]
    print(instructions.join('\n'), { ownDeviceId: result.ownDeviceId, deviceAuthToken: result.deviceAuthToken, tokenKey: TOKEN_KEY })
  } finally {
    prompt.close()
  }
}

async function main (): Promise<void> {
  const [command, ...args] = positionals
  if (!command || options.help) {
    console.log(usage)
    return
  }
  if (command === 'login') return login()
  if (command === 'template' && (args[0] === 'list' || args[0] === 'show')) {
    if (args[0] === 'list') {
      const templates = templateNames().map((name) => ({ name, description: loadTemplate(name).description ?? '' }))
      print(templates.map((t) => `${t.name}\n  ${t.description}`).join('\n'), templates)
    } else {
      const merged = overlayConfigs(args.slice(1).map(loadTemplate))
      console.log(JSON.stringify(merged, null, 2))
    }
    return
  }

  const session = openSession()
  const state = await session.sync()
  const now = Date.now()
  const child = (query?: string) => findChild(state, query ?? options.child)
  const category = (query: string | undefined, childQuery?: string) => {
    const owner = child(childQuery)
    return findCategory(childCategories(state, owner.id), need(query, 'category'))
  }

  switch (command) {
    case 'status': {
      const overview = childOverview(state, child(args[0]).id, now)
      if (state.message) console.error(`server message: ${state.message}`)
      return print(formatOverview(overview), overview)
    }
    case 'device': {
      if (args[0] === 'list') {
        const rows = state.devices.data.map((device) => [
          device.deviceId, device.name, device.model,
          device.currentUserId ? (state.users.data.find((u) => u.id === device.currentUserId)?.name ?? device.currentUserId) : 'not assigned yet'
        ])
        return print(table(['id', 'name', 'model', 'used by'], rows), state.devices.data)
      }
      if (args[0] === 'add') {
        const added = await session.createAddDeviceToken()
        const until = localDateTime(now + TOKEN_LIFETIME_MS, parents(state)[0]?.timeZone ?? 'UTC')
        return print(
          `code: ${added.token}\nenter it on the new device (setup: connected mode → code from another TimeLimit installation)\nvalid until ${until}; a new code cancels this one`,
          { ...added, validUntil: now + TOKEN_LIFETIME_MS }
        )
      }
      if (args[0] === 'assign') {
        const device = findDevice(state, need(args[1], 'device id or name'))
        const target = need(args[2], 'user name or none')
        const parent = parents(state).find((u) => u.name.toLowerCase() === target.toLowerCase())
        return apply(session, [{ type: 'SET_DEVICE_USER', deviceId: device.deviceId, userId: target === 'none' ? '' : (parent ?? child(target)).id }])
      }
      if (args[0] === 'ignore-manipulation') {
        const device = findDevice(state, need(args[1], 'device id or name'))
        if (!device.hadManipulation) return print(`${device.name}: no manipulation warning`, device)
        return apply(session, [{
          type: 'IGNORE_MANIPULATION',
          deviceId: device.deviceId,
          admin: false,
          adminA: false,
          downgrade: false,
          notification: false,
          usageStats: false,
          hadManipulation: true,
          ignoreHadManipulationFlags: device.hadManipulationFlags
        }])
      }
      // @tag:device-flags
      if (args[0] === 'flags') {
        const device = findDevice(state, need(args[1], 'device id or name'))
        const changes = args.slice(2).map((arg) => {
          const [name, value] = arg.split('=')
          const flag = findDeviceFlag(name)
          if (!flag || (value !== 'on' && value !== 'off')) {
            throw new ParentConsoleError(`bad flag change "${arg}"`, `write name=on or name=off; names: ${DEVICE_FLAGS.map((f) => f.name).join(', ')}`)
          }
          return { flag, on: value === 'on' }
        })
        if (changes.length === 0) {
          const rows = DEVICE_FLAGS.map((flag) => [(device.exFlags & flag.bit) !== 0 ? 'on' : 'off', flag.name, isFlagIneffective(flag, device.cProtectionLevel) ? `${flag.title} — ${NOT_DEVICE_OWNER}` : flag.title])
          return print(`${device.name} (${device.deviceId})\n${table(['state', 'flag', 'what'], rows)}`, { deviceId: device.deviceId, exFlags: device.exFlags })
        }
        const mask = changes.reduce((bits, { flag }) => bits | flag.bit, 0)
        const value = changes.reduce((bits, { flag, on }) => on ? bits | flag.bit : bits, 0)
        return apply(session, [{ type: 'UPDATE_DEVICE_EXPERIMENTAL_FLAGS', deviceId: device.deviceId, mask, value }])
      }
      // @tag:child-homescreen
      if (args[0] === 'launcher') {
        const device = findDevice(state, need(args[1], 'device id or name'))
        if (args[2] === undefined) return print(`${device.name} (${device.deviceId}): ${device.launcher || 'not named'}`, { deviceId: device.deviceId, launcher: device.launcher })
        return apply(session, [{ type: 'UPDATE_DEVICE_LAUNCHER', deviceId: device.deviceId, packageName: args[2] === '-' ? '' : args[2] }])
      }
      if (args[0] === 'rename') {
        return apply(session, renameDevice({ device: findDevice(state, need(args[1], 'device id or name')), name: args.slice(2).join(' ') }))
      }
      if (args[0] === 'remove') {
        const device = findDevice(state, need(args[1], 'device id or name'))
        if (device.deviceId === ownDeviceId(config)) {
          throw new ParentConsoleError(`${device.name} (${device.deviceId}) is this console's own device`, 'removing it would cut this console off; remove it from another parent device')
        }
        const label = `${device.name} (${device.deviceId}, ${device.model})`
        if (options['dry-run']) return print(`would remove device ${label}`, { dryRun: true, remove: device })
        await session.removeDevice(device.deviceId)
        return print(`removed device ${label}`, { removed: device })
      }
      throw new ParentConsoleError(`unknown device subcommand "${args[0] ?? ''}"`, 'use device list | device add | device assign | device ignore-manipulation | device flags | device launcher | device rename | device remove')
    }
    case 'usage': {
      const owner = child(args[0])
      const days = Number(options.days ?? 7)
      if (days > STATS_DAYS) console.error(`the sync server keeps time per app for ${STATS_DAYS} days — earlier days show the category counter only`)
      const { fromDay, toDay } = usageDays(state, owner.id, now, Math.min(days, STATS_DAYS))
      const appUsage = await session.appUsage(owner.id, fromDay, toDay).catch((error: unknown) => {
        console.error(`time per app unavailable, showing the category counter only: ${error instanceof Error ? error.message : String(error)}`)
        return []
      })
      const history = usageHistory(state, owner.id, now, days, appUsage)
      const rows = history.days.map((d) => [d.date, ...history.categories.map((c) => hours(d.byCategory[c.id] ?? 0))])
      return print(table(['day', ...history.categories.map((c) => c.title)], rows), history)
    }
    case 'grant': {
      const amount = need(args[1], 'minutes or off')
      if (amount === 'off') return apply(session, revokeExtraTime({ state, category: category(args[0]), minutes: Number.MAX_SAFE_INTEGER / 60000, now }))
      return apply(session, grantExtraTime({ state, category: category(args[0]), minutes: parseDurationMinutes(amount), now }))
    }
    case 'allow': {
      const owner = child()
      const value = need(options.all ? args[0] : args[1], 'duration, HH:MM or off')
      const until = value === 'off' ? 0 : parseUntil(value, now, owner.timeZone)
      if (value !== 'off') console.error(`limits off until ${localDateTime(until, owner.timeZone)} (${owner.timeZone})`)
      return apply(session, options.all ? allowChildUntil(owner, until) : allowCategoryUntil({ state, category: category(args[0]), until, now }))
    }
    case 'lock': {
      // @tag:settings-apply
      if (options.restore !== undefined) {
        if (!options.off) throw new ParentConsoleError('--restore gives settings back, so it goes with --off', 'use lock --off --restore <settingsStamp>')
        const restored = await restoreSettings({ session, storage: stateStorage(), state, settingsStamp: options.restore, dryRun: options['dry-run'] })
        for (const note of restored.notes) console.error(`kept: ${note}`)
        if (options['dry-run']) return print(formatActions(restored.actions), { dryRun: true, ...restored })
        return print(`settings ${restored.settingsStamp} given back: ${restored.actions.length} action(s)`, { ...restored, actions: restored.actions.length })
      }
      const owner = child(args[0])
      // @tag:settings-apply
      if (options.only !== undefined) {
        const sent = await applySettings({ session, storage: stateStorage(), state, child: owner, apps: list(options.only), urls: list(options['only-url']), dryRun: options['dry-run'] })
        if (sent.devices.length === 0) console.error(`warning: ${owner.name} has no devices, so nothing will ever confirm these settings`)
        if (options['dry-run']) return print(formatActions(sent.actions), { dryRun: true, ...sent })
        return print(
          `settings ${sent.settingsStamp}: ${sent.actions.length} action(s) sent, devices ${sent.devices.join(', ') || '-'}\nask whether they hold them: applied ${sent.settingsStamp}`,
          { ...sent, actions: sent.actions.length }
        )
      }
      if (options.off) return apply(session, unlockChild({ state, child: owner }))
      return apply(session, lockChild({ state, child: owner, until: options.until ? parseUntil(options.until, now, owner.timeZone) : undefined }))
    }
    // @tag:settings-apply
    case 'applied': {
      const status = await getSettingsApplyStatus({ session, storage: stateStorage(), state, settingsStamp: need(args[0], 'settingsStamp') })
      const timeZone = parents(state)[0]?.timeZone ?? 'UTC'
      const seen = (at: number | undefined, rounded: boolean | undefined) =>
        at === undefined ? '' : at === 0 ? 'never' : `${localDateTime(at, timeZone)}${rounded ? ' (rounded down to 12 h)' : ''}`
      const verdict = status.superseded ? 'superseded by later settings' : status.applied ? 'applied on every device' : 'not applied yet'
      const rows = status.devices.map((d) => [d.deviceId, d.name, d.state, seen(d.seen, d.seenRounded)])
      return print(`${args[0]}: ${verdict}\n${table(['id', 'name', 'state', 'last seen'], rows)}`, status)
    }
    case 'ban':
      return ban(session, state, args, now)
    case 'limit': {
      const owner = child()
      const days = options.days ? parseDays(options.days) : ALL_DAYS
      if (args[0] === 'set') {
        const value = need(args[2], 'minutes or off')
        const minutes = value === 'off' ? null : parseDurationMinutes(value)
        if (options.week) return apply(session, setWeeklyLimit({ category: category(args[1]), minutes }))
        return apply(session, setDailyLimit({ category: category(args[1]), minutes, days }))
      }
      if (args[0] === 'app') {
        return apply(session, limitApp({ state, childId: owner.id, packageName: need(args[1], 'package'), minutes: parseDurationMinutes(need(args[2], 'minutes')), title: options.title, days }))
      }
      throw new ParentConsoleError(`unknown limit subcommand "${args[0] ?? ''}"`, 'use limit set | limit app')
    }
    // @tag:child-request
    case 'request': {
      if (args[0] === 'list') {
        const owner = child(args[1])
        const packages = [...new Set((owner.requests ?? []).map((request) => request.packageName))]
        // @tag:app-icon
        const tabletApps = state.apiLevel >= APP_ICONS_API_LEVEL && packages.length > 0 ? await session.appIcons(packages) : []
        const rows = requestRows(state, owner.id, now, new Map(tabletApps.map((item) => [item.packageName, { title: item.title }])))
        const outcome = (row: ReturnType<typeof requestRows>[number]) => row.answer === null
          ? row.status
          : `${row.status === 'denied' ? 'denied' : `${row.answer.kind} until ${localDateTime(row.answer.until, owner.timeZone)}`} by ${row.answer.parentName}${row.answer.word ? ` «${row.answer.word}»` : ''}`
        return print(
          rows.length === 0 ? 'no requests today' : table(['id', 'app', 'package', 'tablet', 'asked', 'word', 'state'], rows.map((row) => [row.id, row.title, row.packageName, row.device, localDateTime(row.createdAt, owner.timeZone), row.word, outcome(row)])),
          rows
        )
      }
      return apply(session, requestAnswerActions({ state, args, word: options.word, now }))
    }
    case 'category': {
      // @tag:app-hidden
      if (args[0] === 'hide') {
        const hidden = onOrOff(args[2], 'category hide <category> [off]')
        return apply(session, [{ type: 'UPDATE_CATEGORY_FLAGS', categoryId: category(need(args[1], 'category')).id, modified: CATEGORY_HIDDEN, values: hidden ? CATEGORY_HIDDEN : 0 }])
      }
      if (args[0] !== 'rename') throw new ParentConsoleError(`unknown category subcommand "${args[0] ?? ''}"`, 'use category rename <category> <new title> | category hide <category> [off]')
      return apply(session, renameCategory({ category: category(need(args[1], 'category')), title: args.slice(2).join(' ') }))
    }
    case 'child': {
      if (args[0] === 'remove') return apply(session, [{ type: 'REMOVE_USER', userId: child(need(args[1], 'child name')).id }])
      // stopgap until the current device becomes plain accounting (tim-472), which removes this
      if (args[0] === 'relax') {
        const relax = need(args[2], 'on|off')
        if (relax !== 'on' && relax !== 'off') throw new ParentConsoleError(`expected on or off, got "${relax}"`, 'use child relax <name> on|off')
        return apply(session, [{ type: 'SET_RELAX_PRIMARY_DEVICE', userId: child(need(args[1], 'child name')).id, relax: relax === 'on' }])
      }
      if (args[0] !== 'add') throw new ParentConsoleError(`unknown child subcommand "${args[0] ?? ''}"`, 'use child add <name> [--time-zone TZ] | child remove <name> | child relax <name> on|off')
      const timeZone = options['time-zone'] ?? state.users.data.find((user) => user.type === 'parent')?.timeZone ?? 'Europe/Belgrade'
      return apply(session, addChild({ name: args.slice(1).join(' '), timeZone }).actions)
    }
    case 'app': {
      // @tag:app-allowance
      if (args[0] === 'allowance') {
        if (args[2] !== 'off') throw new ParentConsoleError(`expected off, got "${args[2] ?? ''}"`, 'use app allowance <package> off')
        return apply(session, setAppAllowance({ childId: child().id, packageName: need(args[1], 'package'), until: 0 }))
      }
      // @tag:app-hidden
      if (args[0] === 'hide') {
        const hidden = onOrOff(args[2], 'app hide <package> [off]')
        const owner = child()
        const packageName = need(args[1], 'package')
        const rule = owner.appRules?.find((item) => item.packageName === packageName)
        return apply(session, [{ type: 'SET_APP_RULE', userId: owner.id, packageName, days: rule?.days ?? ALL_DAYS, limitMinutes: rule?.limitMinutes ?? -1, hidden }])
      }
      if (args[0] !== 'move') throw new ParentConsoleError(`unknown app subcommand "${args[0] ?? ''}"`, 'use app move <package> <category|none> | app allowance <package> off | app hide <package> [off]')
      const owner = child()
      const target = need(args[2], 'category or none')
      return apply(session, moveApp({ state, childId: owner.id, packageName: need(args[1], 'package'), target: target === 'none' ? null : category(target) }))
    }
    case 'filter': {
      const owner = child(args[0] === 'show' ? args[1] : undefined)
      if (args[0] === 'show') {
        const filter = owner.urlFilter ?? null
        return print(filter ? `enabled: ${filter.enabled}\nallow: ${filter.allow.join(' ') || '-'}\nblock: ${filter.block.join(' ') || '-'}` : `no url filter (server apiLevel ${state.apiLevel})`, filter)
      }
      if (args[0] === 'set') return apply(session, setUrlFilter({ state, childId: owner.id, filter: { enabled: true, allow: list(options.allow), block: list(options.block) } }))
      if (args[0] === 'off') return apply(session, setUrlFilter({ state, childId: owner.id, filter: { enabled: false, allow: owner.urlFilter?.allow ?? [], block: owner.urlFilter?.block ?? [] } }))
      throw new ParentConsoleError(`unknown filter subcommand "${args[0] ?? ''}"`, 'use filter show | set | off')
    }
    case 'export': {
      const exported = exportChild(state, child(args[0]).id)
      const text = JSON.stringify(exported, null, 2) + '\n'
      if (options.out) {
        writeFileSync(options.out, text)
        console.error(`written ${options.out}`)
      } else {
        process.stdout.write(text)
      }
      return
    }
    case 'import': {
      const file = need(args[0], 'config file')
      const imported = JSON.parse(readFileSync(file, 'utf8')) as PortableConfig
      return importConfig(session, state, imported)
    }
    case 'template': {
      if (args[0] !== 'apply') throw new ParentConsoleError(`unknown template subcommand "${args[0] ?? ''}"`, 'use template list | show | apply')
      if (args.length < 2) throw new ParentConsoleError('name at least one template', `templates: ${templateNames().join(', ')}`)
      return importConfig(session, state, overlayConfigs(args.slice(1).map(loadTemplate)))
    }
    default:
      throw new ParentConsoleError(`unknown command "${command}"`, 'see `timelimit-parent --help`')
  }
}

async function importConfig (session: SyncClient, state: FamilyState, config: PortableConfig): Promise<void> {
  const target = options['new-child']
    ? { newChild: { name: options['new-child'], timeZone: options['time-zone'] } }
    : { childId: findChild(state, options.child).id }
  const plan = planImport({ state, target, config, mode: options.replace ? 'replace' : 'merge' })
  return apply(session, plan.actions, plan.warnings)
}

async function ban (session: SyncClient, state: FamilyState, args: string[], now: number): Promise<void> {
  const [sub, ...rest] = args
  const owner = findChild(state, sub === 'list' ? rest[0] ?? options.child : options.child)
  const categories = childCategories(state, owner.id)
  const bans = readBans(categories)
  if (sub === 'list') {
    const overview = childOverview(state, owner.id, now)
    const titles = new Map(categories.map((c) => [c.id, c.base.title]))
    const rows = overview.bans.map((b, i) => [String(i + 1), `${formatClock(b.start)}-${formatClock((b.end + 1) % 1440)}`, formatDays(b.days), b.hard ? 'hard' : 'soft', b.activeNow ? 'yes' : '', b.categoryIds.map((id) => titles.get(id)).join(', ')])
    return print(table(['#', 'time', 'days', 'kind', 'active', 'categories'], rows), overview.bans)
  }
  const selected = () => options['all-categories'] ? categories : list(options.categories).map((q) => findCategory(categories, q))
  if (sub === 'add') {
    const targets = selected()
    if (targets.length === 0) throw new ParentConsoleError('a ban needs categories', 'pass --categories a,b or --all-categories')
    const start = parseClock(need(options.from, '--from')) % 1440
    const end = (parseClock(need(options.to, '--to')) + 1439) % 1440
    return apply(session, addBanActions(targets, { days: parseDays(options.days ?? 'all'), start, end, hard: !options.soft }))
  }
  if (sub === 'rm') {
    const index = Number(need(rest[0], 'ban number from `ban list`')) - 1
    const target = bans[index]
    if (!target) throw new ParentConsoleError(`no ban number ${index + 1}`, `there are ${bans.length} bans, see \`ban list\``)
    return apply(session, removeBanActions(target, options.categories ? selected().map((c) => c.id) : undefined))
  }
  throw new ParentConsoleError(`unknown ban subcommand "${sub ?? ''}"`, 'use ban list | add | rm')
}

main().catch((ex: unknown) => {
  if (ex instanceof ParentConsoleError) {
    const payload = { error: ex.message, hint: ex.hint }
    if (options.json) console.log(JSON.stringify(payload, null, 2))
    else console.error(`error: ${ex.message}${ex.hint ? `\n  what to do: ${ex.hint}` : ''}`)
  } else {
    console.error(ex)
  }
  process.exitCode = 1
})

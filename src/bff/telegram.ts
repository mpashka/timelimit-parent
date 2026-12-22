import { type ChildRequestNotice, childRequestTitle } from './push.ts'

// @tag:child-request-notify

/**
 * The bot that posts child requests into the parents' Telegram group. The token is the server's
 * (vault); which group and whether at all is the family's setting. `defaultChatId` is the group of
 * a family that has not set one yet.
 */
export interface TelegramConfig {
  botToken: string
  defaultChatId: string
  /** The console's address; the message links to its requests panel. Empty — no link. */
  consoleUrl: string
  /** Tests and the mock answer instead of api.telegram.org. */
  fetch?: typeof fetch
}

export interface TelegramChat { id: string, title: string }

const REQUEST_TIMEOUT_MS = 10_000

export function telegramConfigFromEnv (env: NodeJS.ProcessEnv): TelegramConfig | undefined {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim()
  if (!botToken) return undefined
  return { botToken, defaultChatId: env.TELEGRAM_CHAT_ID?.trim() ?? '', consoleUrl: env.PARENT_CONSOLE_URL?.trim() ?? '' }
}

/** A refusal of the Bot API, in its own words — «chat not found» when the bot is not in the group. */
export class TelegramError extends Error {}

export class TelegramBot {
  private readonly config: TelegramConfig
  private readonly fetchImpl: typeof fetch

  constructor (config: TelegramConfig) {
    this.config = config
    this.fetchImpl = config.fetch ?? fetch
  }

  get consoleUrl (): string { return this.config.consoleUrl }
  get defaultChatId (): string { return this.config.defaultChatId }

  private async call<T> (method: string, body: Record<string, unknown>): Promise<T> {
    const response = await this.fetchImpl(`https://api.telegram.org/bot${this.config.botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    const answer = await response.json().catch(() => ({})) as { ok?: boolean, result?: T, description?: string }
    // never the URL: it holds the token
    if (!response.ok || answer.ok !== true) throw new TelegramError(`Telegram ${method} answered ${response.status}: ${answer.description ?? 'no description'}`)
    return answer.result as T
  }

  /** The group as the bot sees it; fails when the bot is not in it. */
  async chat (chatId: string): Promise<TelegramChat> {
    const chat = await this.call<{ id: number, title?: string, username?: string, first_name?: string }>('getChat', { chat_id: chatId })
    return { id: String(chat.id), title: chat.title ?? chat.username ?? chat.first_name ?? String(chat.id) }
  }

  /** `@name` of the bot — the one to add to the group. */
  async username (): Promise<string> {
    return `@${(await this.call<{ username: string }>('getMe', {})).username}`
  }

  async send (chatId: string, text: string): Promise<void> {
    await this.call('sendMessage', { chat_id: chatId, text })
  }
}

/** The message about a new child request: the same lines as the Web Push, plus the link to the requests panel. */
export function childRequestText (notice: ChildRequestNotice, consoleUrl: string): string {
  return [
    childRequestTitle(notice),
    notice.appTitle && notice.categoryTitle ? `Категория: ${notice.categoryTitle}` : null,
    notice.word ? `«${notice.word}»` : null,
    `Устройство: ${notice.deviceName}`,
    consoleUrl ? `${consoleUrl}#/requests` : null
  ].filter((line) => line !== null).join('\n')
}

/** A group id as Telegram gives it (`-100…` for a supergroup) or a public `@name`. */
export const isChatId = (value: string): boolean => /^-?\d{1,20}$/.test(value) || /^@[A-Za-z0-9_]{5,32}$/.test(value)

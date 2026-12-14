import { silentLogger, type Logger } from "./logger.js";

/** The slice of the Telegram Bot API the bridge uses; the real one is grammY (below), tests use a fake. */
export interface TelegramApi {
  start(onText: (chatId: string, text: string) => void): Promise<void>;
  send(chatId: string, text: string): Promise<void>;
  stop(): Promise<void>;
}

export interface TelegramOptions {
  allowedChatIds: string[];
  pairingMode: boolean;
}

/**
 * Telegram is a notifier and a limited backup channel; it can never approve anything.
 * Updates from any chat that is not allow-listed are ignored silently, with one exception:
 * in pairing mode only, /start and /whoami tell the sender their chat id so it can be added to the allow-list.
 */
export class TelegramChannel {
  constructor(
    private api: TelegramApi,
    private opts: TelegramOptions,
    private onJobText: (chatId: string, text: string) => void,
    private log: Logger = silentLogger,
  ) {}

  async start(): Promise<void> {
    await this.api.start((chatId, text) => this.handle(chatId, text));
  }

  stop(): Promise<void> {
    return this.api.stop();
  }

  handle(chatId: string, text: string): void {
    const trimmed = text.trim();
    if (!this.opts.allowedChatIds.includes(chatId)) {
      if (this.opts.pairingMode && /^\/(start|whoami)\b/.test(trimmed)) {
        void this.api
          .send(chatId, `Your chat id is ${chatId}. Add it to allowedChatIds in bridge.json, then turn pairingMode off.`)
          .catch((e) => this.log.warn(`telegram reply failed: ${e?.message}`));
      }
      return;
    }
    if (!trimmed || trimmed.startsWith("/")) return;
    this.onJobText(chatId, trimmed.slice(0, 4000));
  }

  send(chatId: string, text: string): Promise<void> {
    return this.api.send(chatId, text);
  }

  /** To every allow-listed chat. */
  async notify(text: string): Promise<void> {
    await Promise.all(this.opts.allowedChatIds.map((id) => this.api.send(id, text).catch((e) => this.log.warn(`telegram notify failed: ${e?.message}`))));
  }
}

/** Real implementation over grammY long polling (outbound HTTPS only). */
export class GrammyApi implements TelegramApi {
  private bot: import("grammy").Bot | null = null;
  constructor(private token: string, private log: Logger = silentLogger) {}

  async start(onText: (chatId: string, text: string) => void): Promise<void> {
    const { Bot } = await import("grammy");
    const bot = new Bot(this.token);
    this.bot = bot;
    bot.on("message:text", (ctx) => onText(String(ctx.chat.id), ctx.message.text));
    bot.catch((e) => this.log.warn(`telegram error: ${e.message}`));
    // bot.start() resolves only when polling stops, so it is not awaited; failures are logged and retried by grammY.
    void bot.start({ drop_pending_updates: true, onStart: (me) => this.log.info(`telegram bot @${me.username} is polling`) }).catch((e) =>
      this.log.error(`telegram polling stopped: ${e.message}`),
    );
  }

  async send(chatId: string, text: string): Promise<void> {
    await this.bot?.api.sendMessage(chatId, text.slice(0, 4000), { link_preview_options: { is_disabled: true } });
  }

  async stop(): Promise<void> {
    await this.bot?.stop();
  }
}

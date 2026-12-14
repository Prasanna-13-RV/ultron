import { Bridge } from "./bridge.js";
import { loadConfig, ultronHome } from "./config.js";
import { CoreLink, readLinkFile } from "./coreLink.js";
import { FirestoreBus } from "./firestoreBus.js";
import { Heartbeat } from "./heartbeat.js";
import { createLogger } from "./logger.js";
import { GrammyApi, TelegramChannel } from "./telegram.js";

const VERSION = "0.1.0";

async function main(): Promise<void> {
  const log = createLogger();
  const cfg = loadConfig();
  const home = ultronHome();
  log.info(`ULTRON bridge ${VERSION} starting (office ${cfg.officeId})`);

  const bus = await FirestoreBus.connect(cfg, log);
  const link = new CoreLink(() => readLinkFile(home), VERSION, log);
  const heartbeat = new Heartbeat((s) => bus.writeStatus(s), VERSION, undefined, undefined, (e) => log.warn(`heartbeat write failed: ${(e as Error).message}`));

  let bridge: Bridge;
  const telegram = cfg.telegram
    ? new TelegramChannel(new GrammyApi(cfg.telegram.botToken, log), { allowedChatIds: cfg.telegram.allowedChatIds, pairingMode: cfg.telegram.pairingMode }, (chat, text) => bridge.onTelegramText(chat, text), log)
    : undefined;
  if (cfg.telegram?.pairingMode) log.warn("Telegram pairing mode is ON: anyone can ask the bot for their chat id. Turn it off once you have yours.");
  if (cfg.telegram && cfg.telegram.allowedChatIds.length === 0 && !cfg.telegram.pairingMode) log.warn("Telegram has no allowed chat ids, so it will ignore everyone.");

  bridge = new Bridge({ bus, link, heartbeat, telegram, log });
  await bridge.start();

  const shutdown = async () => {
    log.info("shutting down");
    await bridge.stop().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("unhandledRejection", (e) => log.error(`unhandled rejection: ${(e as Error)?.message ?? e}`));
}

main().catch((e) => {
  console.error(`ULTRON bridge could not start: ${e.message}`);
  process.exit(1);
});

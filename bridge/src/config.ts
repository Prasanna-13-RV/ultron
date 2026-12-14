import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export function ultronHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.ULTRON_HOME || join(env.LOCALAPPDATA || join(homedir(), ".local", "share"), "Ultron");
}

const Config = z.object({
  firebase: z.object({
    apiKey: z.string().min(10),
    authDomain: z.string().min(3),
    projectId: z.string().min(3),
    appId: z.string().min(3),
  }),
  officeId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "officeId may only contain letters, numbers, _ and -"),
  laptop: z.object({ email: z.string().email(), password: z.string().min(6) }),
  telegram: z
    .object({
      botToken: z.string().regex(/^\d+:[A-Za-z0-9_-]{30,}$/, "that does not look like a Telegram bot token"),
      allowedChatIds: z.array(z.union([z.number().int(), z.string().regex(/^-?\d+$/)]).transform(String)).default([]),
      pairingMode: z.boolean().default(false),
    })
    .optional(),
});
export type Config = z.infer<typeof Config>;

const ENV_MAP: Array<[string, (c: any, v: string) => void]> = [
  ["ULTRON_BRIDGE_FIREBASE_API_KEY", (c, v) => ((c.firebase ??= {}).apiKey = v)],
  ["ULTRON_BRIDGE_FIREBASE_AUTH_DOMAIN", (c, v) => ((c.firebase ??= {}).authDomain = v)],
  ["ULTRON_BRIDGE_FIREBASE_PROJECT_ID", (c, v) => ((c.firebase ??= {}).projectId = v)],
  ["ULTRON_BRIDGE_FIREBASE_APP_ID", (c, v) => ((c.firebase ??= {}).appId = v)],
  ["ULTRON_BRIDGE_OFFICE_ID", (c, v) => (c.officeId = v)],
  ["ULTRON_BRIDGE_LAPTOP_EMAIL", (c, v) => ((c.laptop ??= {}).email = v)],
  ["ULTRON_BRIDGE_LAPTOP_PASSWORD", (c, v) => ((c.laptop ??= {}).password = v)],
  ["ULTRON_BRIDGE_TELEGRAM_BOT_TOKEN", (c, v) => ((c.telegram ??= {}).botToken = v)],
  ["ULTRON_BRIDGE_TELEGRAM_CHAT_IDS", (c, v) => ((c.telegram ??= {}).allowedChatIds = v.split(",").map((s) => s.trim()).filter(Boolean))],
];

/** Reads bridge.json (if present) and lets ULTRON_BRIDGE_* environment variables override it. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, file = join(ultronHome(env), "bridge.json")): Config {
  let raw: any = {};
  try {
    raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (e: any) {
    if (e.code !== "ENOENT") throw new Error(`Cannot read ${file}: ${e.message}`);
  }
  for (const [name, apply] of ENV_MAP) if (env[name]) apply(raw, env[name]!);
  const parsed = Config.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`Invalid bridge configuration (${file}):\n${problems}`);
  }
  return parsed.data;
}

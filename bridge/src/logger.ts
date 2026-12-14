const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

export interface Logger {
  debug(msg: string, extra?: object): void;
  info(msg: string, extra?: object): void;
  warn(msg: string, extra?: object): void;
  error(msg: string, extra?: object): void;
}

/** Plain one-line logger. Callers must never pass secrets or message content: the bridge only has ids and states. */
export function createLogger(min: Level = (process.env.ULTRON_LOG as Level) || "info", sink: (line: string) => void = console.log): Logger {
  const emit = (level: Level) => (msg: string, extra?: object) => {
    if (LEVELS[level] < LEVELS[min]) return;
    sink(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}${extra ? " " + JSON.stringify(extra) : ""}`);
  };
  return { debug: emit("debug"), info: emit("info"), warn: emit("warn"), error: emit("error") };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

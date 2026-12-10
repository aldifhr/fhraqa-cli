import pc from "picocolors";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVELS: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

let currentLevel: LogLevel = "info";

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

export function getLogLevel(): LogLevel {
  return currentLevel;
}

function enabled(level: LogLevel): boolean {
  return LEVELS[level] >= LEVELS[currentLevel];
}

export const log = {
  debug(message: string, ...args: unknown[]): void {
    if (enabled("debug")) console.error(pc.gray(`[debug] ${message}`), ...args);
  },
  info(message: string, ...args: unknown[]): void {
    if (enabled("info")) console.log(message, ...args);
  },
  warn(message: string, ...args: unknown[]): void {
    if (enabled("warn")) console.error(pc.yellow(`⚠ ${message}`), ...args);
  },
  error(message: string, ...args: unknown[]): void {
    if (enabled("error")) console.error(pc.red(`✖ ${message}`), ...args);
  },
  success(message: string, ...args: unknown[]): void {
    if (enabled("info")) console.log(pc.green(`✔ ${message}`), ...args);
  },
  step(message: string): void {
    if (enabled("info")) console.log(pc.cyan(`→ ${message}`));
  },
  raw(message: string): void {
    if (enabled("info")) process.stdout.write(message);
  },
};

export const symbols = {
  pass: pc.green("✓"),
  fail: pc.red("✗"),
  skip: pc.yellow("○"),
  run: pc.cyan("•"),
  warn: pc.yellow("!"),
};

export { pc };

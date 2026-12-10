import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import pc from "picocolors";
import { symbols } from "../utils/logger.js";

export function banner(): string {
  return pc.bold(pc.cyan("fhraqa")) + pc.gray("  AI-native browser testing");
}

export function header(title: string): void {
  console.log(`\n${pc.bold(title)}`);
  console.log(pc.gray("─".repeat(Math.min(60, Math.max(12, title.length)))));
}

export function section(title: string): void {
  console.log(`\n${pc.bold(pc.cyan(title))}`);
}

export function keyValue(rows: Array<[string, unknown]>): void {
  const width = Math.max(...rows.map(([key]) => key.length), 1);
  for (const [key, value] of rows) {
    console.log(`  ${pc.gray(key.padEnd(width))}  ${value === undefined || value === "" ? pc.gray("—") : value}`);
  }
}

export function table(headers: string[], rows: Array<Array<unknown>>): void {
  const cells = rows.map((row) => row.map((cell) => String(cell ?? "")));
  const widths = headers.map((head, index) =>
    Math.max(head.length, ...cells.map((row) => row[index]?.length ?? 0), 0),
  );
  const line = (values: string[]) =>
    console.log("  " + values.map((value, i) => value.padEnd(widths[i] ?? 0)).join("  "));
  line(headers.map((h) => pc.bold(h)));
  line(widths.map((w) => pc.gray("─".repeat(w))));
  for (const row of cells) line(row);
  if (cells.length === 0) console.log(pc.gray("  (none)"));
}

export function statusLabel(status: string): string {
  switch (status) {
    case "passed":
      return pc.green(`${symbols.pass} passed`);
    case "failed":
      return pc.red(`${symbols.fail} failed`);
    case "cancelled":
      return pc.yellow(`${symbols.skip} cancelled`);
    case "running":
    case "queued":
      return pc.cyan(`${symbols.run} ${status}`);
    default:
      return pc.gray(status);
  }
}

export function severityLabel(severity: string): string {
  const color =
    severity === "critical" || severity === "high"
      ? pc.red
      : severity === "medium"
        ? pc.yellow
        : pc.cyan;
  return color(severity);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function stepLine(index: number, status: string, message: string): void {
  const icon =
    status === "passed" ? symbols.pass : status === "failed" ? symbols.fail : symbols.skip;
  console.log(`  ${icon} ${pc.gray(String(index).padStart(2))}  ${message}`);
}

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export function bullet(text: string): void {
  console.log(`  ${pc.cyan("•")} ${text}`);
}

export function hint(text: string): void {
  console.log(pc.gray(`  ${text}`));
}

export async function promptText(question: string, defaultValue?: string): Promise<string> {
  const rl = createInterface({ input, output });
  try {
    const suffix = defaultValue ? ` ${pc.gray(`[${defaultValue}]`)}` : "";
    const answer = (await rl.question(`${question}${suffix}: `)).trim();
    return answer || defaultValue || "";
  } finally {
    rl.close();
  }
}

export async function promptSecret(question: string): Promise<string> {
  if (!input.isTTY) return promptText(question);
  output.write(`${question}: `);
  return new Promise<string>((resolve) => {
    let buffer = "";
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    const cleanup = () => {
      input.off("data", onData);
      input.setRawMode(wasRaw ?? false);
      input.pause();
    };
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\n" || char === "\r") {
          cleanup();
          output.write("\n");
          resolve(buffer.trim());
          return;
        }
        if (char === "\u0003") {
          cleanup();
          output.write("\n");
          resolve("");
          return;
        }
        if (char === "\u007f" || char === "\b") {
          buffer = buffer.slice(0, -1);
          continue;
        }
        buffer += char;
        output.write("*");
      }
    };
    input.on("data", onData);
  });
}

export async function confirm(question: string, defaultValue = false): Promise<boolean> {
  const answer = await promptText(`${question} (y/N)`, defaultValue ? "y" : "n");
  return /^y(es)?$/i.test(answer);
}

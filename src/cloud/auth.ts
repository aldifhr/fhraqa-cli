import { dirname } from "node:path";
import { ensureDir, readJson, remove, writeJson } from "../utils/fs.js";
import { CREDENTIALS_FILE } from "../utils/paths.js";
import type { Credentials } from "./types.js";

/**
 * Defensive shape check so malformed or truncated credential files never leak
 * into the rest of the CLI as partially-typed values.
 */
function isCredentials(value: unknown): value is Credentials {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.token === "string" &&
    candidate.token.length > 0 &&
    typeof candidate.endpoint === "string" &&
    candidate.endpoint.length > 0 &&
    typeof candidate.obtainedAt === "string" &&
    candidate.obtainedAt.length > 0 &&
    (candidate.account === undefined || typeof candidate.account === "string") &&
    (candidate.expiresAt === undefined || typeof candidate.expiresAt === "string") &&
    (candidate.refreshToken === undefined || typeof candidate.refreshToken === "string")
  );
}

function maskToken(token: string): string {
  if (token.length <= 8) return "•".repeat(token.length);
  return `${token.slice(0, 4)}${"•".repeat(Math.max(4, token.length - 8))}${token.slice(-4)}`;
}

/** Return a copy of the credentials safe to print or log (tokens are masked). */
export function redact(credentials: Credentials): Credentials {
  return {
    ...credentials,
    token: maskToken(credentials.token),
    ...(credentials.refreshToken !== undefined ? { refreshToken: maskToken(credentials.refreshToken) } : {}),
  };
}

/** Reads and writes the on-disk token store at `~/.fhraqa/credentials.json`. */
export class CredentialStore {
  constructor(private readonly file: string = CREDENTIALS_FILE) {}

  async get(): Promise<Credentials | null> {
    const value = readJson<unknown>(this.file);
    return isCredentials(value) ? value : null;
  }

  async set(credentials: Credentials): Promise<void> {
    ensureDir(dirname(this.file));
    writeJson(this.file, credentials, true);
  }

  async clear(): Promise<void> {
    remove(this.file);
  }
}

import { BrowserError } from "../utils/errors.js";
import { PlaywrightProvider } from "./playwright/provider.js";
import type {
  BrowserLaunchOptions,
  BrowserProvider,
  BrowserSession,
  DoctorReport,
} from "./types.js";

/** Registry of browser providers and owner of all launched sessions. */
export class BrowserManager {
  private readonly providers = new Map<string, BrowserProvider>();
  private readonly sessions = new Set<BrowserSession>();

  constructor(providers: BrowserProvider[] = [new PlaywrightProvider()]) {
    for (const provider of providers) this.register(provider);
  }

  register(provider: BrowserProvider): void {
    this.providers.set(provider.name, provider);
  }

  provider(name?: string): BrowserProvider {
    if (!name) {
      const first = this.providers.values().next().value;
      if (!first) throw new BrowserError("No browser providers are registered");
      return first;
    }
    const provider = this.providers.get(name);
    if (!provider) {
      throw new BrowserError(
        `Unknown browser provider: ${name}`,
        `Available providers: ${this.listProviders().join(", ") || "none"}`,
      );
    }
    return provider;
  }

  listProviders(): string[] {
    return [...this.providers.keys()];
  }

  async session(
    options: BrowserLaunchOptions,
    artifactsDir?: string,
  ): Promise<BrowserSession> {
    const session = await this.provider().launch(options, artifactsDir);
    this.sessions.add(session);
    return session;
  }

  async shutdownAll(): Promise<void> {
    const open = [...this.sessions];
    this.sessions.clear();
    await Promise.all(open.map((session) => session.close().catch(() => undefined)));
  }

  async doctor(name?: string): Promise<DoctorReport> {
    return this.provider(name).doctor();
  }
}

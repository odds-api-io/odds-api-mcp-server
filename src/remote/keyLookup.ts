export interface KeyLookupResult {
  apiKey: string | null;
  plan: string | null;
}

export interface KeyLookupOptions {
  url: string;
  secret: string;
  ttlMs?: number;
  maxEntries?: number;
  timeoutMs?: number;
}

export class KeyLookup {
  private readonly cache = new Map<string, { result: KeyLookupResult; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly timeoutMs: number;

  constructor(private readonly options: KeyLookupOptions) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  async lookup(email: string): Promise<KeyLookupResult> {
    const normalized = email.trim();
    const cached = this.cache.get(normalized);
    if (cached && cached.expiresAt > Date.now()) return cached.result;

    const url = new URL(this.options.url);
    url.searchParams.set("email", normalized);
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${this.options.secret}`, Accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Error(`key lookup failed: ${error instanceof Error ? error.name : "error"}`);
    }
    if (!response.ok) throw new Error(`key lookup failed: HTTP ${response.status}`);

    const body = (await response.json()) as Partial<KeyLookupResult>;
    const result: KeyLookupResult = {
      apiKey: typeof body.apiKey === "string" && body.apiKey ? body.apiKey : null,
      plan: typeof body.plan === "string" ? body.plan : null,
    };

    if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(normalized, { result, expiresAt: Date.now() + this.ttlMs });
    return result;
  }
}

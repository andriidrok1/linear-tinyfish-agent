// Thin client for the parts of the TinyFish API this agent uses.
// Reference: https://docs.tinyfish.ai/api-reference/automation/run-browser-automation-with-sse-streaming

export const TINYFISH_BASE = "https://agent.tinyfish.ai";

export interface RunRequest {
  url: string;
  goal: string;
  browser_profile?: "lite" | "stealth";
  proxy_config?: { enabled: boolean; country_code?: string };
  output_schema?: Record<string, unknown>;
  agent_config?: { max_steps?: number; max_duration_seconds?: number };
}

export type TinyFishEvent =
  | { type: "STARTED"; run_id: string; timestamp: string }
  | { type: "STREAMING_URL"; run_id: string; streaming_url: string; timestamp: string }
  | { type: "PROGRESS"; run_id: string; purpose: string; timestamp: string }
  | { type: "HEARTBEAT"; timestamp: string }
  | {
      type: "COMPLETE";
      run_id: string;
      status: "COMPLETED" | "FAILED" | "CANCELLED";
      result?: Record<string, unknown> | null;
      error?: string;
      help_message?: string;
      timestamp: string;
    }
  | { type: string; [key: string]: unknown };

export class TinyFishError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) {
    super(message);
  }
}

/** Every http(s) URL in a JSON value, e.g. an "Add money" link in error.details. */
function urlsIn(value: unknown): string[] {
  if (typeof value === "string") return value.match(/https?:\/\/[^\s"'<>)\]]+/g) ?? [];
  if (value && typeof value === "object") return Object.values(value).flatMap(urlsIn);
  return [];
}

/**
 * The error text shown in Linear: message, code, help text and any link TinyFish sent
 * (402 "wallet empty" carries an Add money link), so the reader knows what to do next.
 */
export function tinyFishErrorText(status: number, body: any): { message: string; code?: string } {
  const err = body?.error && typeof body.error === "object" ? body.error : body ?? {};
  const code: string | undefined = typeof err.code === "string" ? err.code : undefined;
  const base = (typeof err.message === "string" && err.message) || (typeof body?.error === "string" && body.error) || `TinyFish HTTP ${status}`;
  const help = [err.help_message, err.help, typeof err.details === "string" ? err.details : undefined].filter((x) => typeof x === "string" && x);
  const links = [...new Set(urlsIn([err.details, err.help_url, err.help_message, body?.help_url]))];
  const linkText = links.map((u) => (status === 402 || /CREDIT|BALANCE|WALLET|PAYMENT/i.test(code ?? "") ? `[Add money](${u})` : u));
  const parts = [`${base}${code ? ` (${code})` : ""}.`, ...help, ...linkText];
  return { message: parts.join(" ").replace(/\.\./g, "."), code };
}

const RETRYABLE_CODES = new Set(["SERVICE_BUSY", "RATE_LIMITED", "RATE_LIMIT_EXCEEDED", "TOO_MANY_REQUESTS"]);

export interface TinyFishClientOptions {
  /** Waits before each retry of a 429 / SERVICE_BUSY. */
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
}

/** Splits an SSE byte stream into parsed `data:` JSON payloads. */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<TinyFishEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let sep: RegExpExecArray | null;
    while ((sep = /\r?\n\r?\n/.exec(buffer))) {
      const block = buffer.slice(0, sep.index);
      buffer = buffer.slice(sep.index + sep[0].length);
      const event = parseBlock(block);
      if (event) yield event;
    }
  }
  const tail = parseBlock(buffer + decoder.decode());
  if (tail) yield tail;
}

function parseBlock(block: string): TinyFishEvent | undefined {
  const data = block
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).replace(/^ /, ""))
    .join("\n");
  if (!data) return undefined;
  try {
    return JSON.parse(data);
  } catch {
    return undefined; // ignore keep-alive noise we can't read
  }
}

export class TinyFishClient {
  private retryDelaysMs: number[];
  private sleep: (ms: number) => Promise<void>;

  constructor(
    private apiKey: string,
    private fetchImpl: typeof fetch = fetch,
    private base = TINYFISH_BASE,
    opts: TinyFishClientOptions = {},
  ) {
    this.retryDelaysMs = opts.retryDelaysMs ?? [2000, 6000];
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private headers() {
    return { "X-API-Key": this.apiKey, "Content-Type": "application/json" };
  }

  private async error(res: Response): Promise<TinyFishError> {
    const body: any = await res.json().catch(() => ({}));
    const { message, code } = tinyFishErrorText(res.status, body);
    return new TinyFishError(message, code, res.status);
  }

  /** fetch that retries 429 and SERVICE_BUSY a couple of times, then throws a TinyFishError. */
  private async call(path: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(`${this.base}${path}`, init);
      if (res.ok) return res;
      const err = await this.error(res);
      const retryable = res.status === 429 || RETRYABLE_CODES.has(err.code ?? "");
      if (!retryable || attempt >= this.retryDelaysMs.length || init.signal?.aborted) throw err;
      await this.sleep(this.retryDelaysMs[attempt]);
      if (init.signal?.aborted) throw err;
    }
  }

  /** POST /v1/automation/run-sse and yield events until the stream ends. */
  async *runSse(req: RunRequest, signal?: AbortSignal): AsyncGenerator<TinyFishEvent> {
    const res = await this.call("/v1/automation/run-sse", {
      method: "POST",
      headers: { ...this.headers(), Accept: "text/event-stream" },
      body: JSON.stringify(req),
      signal,
    });
    if (!res.body) throw new TinyFishError("TinyFish returned an empty stream");
    yield* parseSse(res.body);
  }

  /** GET /v1/runs/{id}. Used after COMPLETE for num_of_steps, which the SSE event doesn't carry. */
  async getRun(runId: string): Promise<{ num_of_steps: number | null; started_at: string | null; finished_at: string | null }> {
    const res = await this.call(`/v1/runs/${encodeURIComponent(runId)}?screenshots=none&html=none`, { headers: this.headers() });
    return res.json() as any;
  }

  async cancelRun(runId: string): Promise<void> {
    await this.call(`/v1/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST", headers: this.headers() });
  }

  /** POST /v1/monitors, a Page Monitor (fetch). https://docs.tinyfish.ai/tinymonitor/api-reference */
  async createPageMonitor(input: { url: string; name: string; purpose: string; schedule_cron: string }): Promise<{ id: string }> {
    const res = await this.call("/v1/monitors", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        type: "fetch",
        name: input.name.slice(0, 100),
        config: { url: input.url, format: "markdown" },
        schedule_cron: input.schedule_cron,
        purpose: input.purpose.slice(0, 2000),
      }),
    });
    const body: any = await res.json();
    return { id: body.monitor.id };
  }
}

/** Limits how many TinyAgent runs are open at once (pay-as-you-go accounts get 2). */
export class Semaphore {
  private waiting: (() => void)[] = [];
  constructor(private free: number) {
    if (!Number.isInteger(free) || free < 1) throw new Error(`Semaphore size must be a positive integer, got ${free}`);
  }

  /** True when the next run() would have to wait for a slot. */
  get full(): boolean {
    return this.free === 0;
  }

  /** Runs `fn` once a slot is free. Aborting `signal` while queued leaves the queue and rejects. */
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    if (this.free > 0) this.free--;
    else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const i = this.waiting.indexOf(take);
          if (i >= 0) this.waiting.splice(i, 1);
          reject(signal!.reason ?? new Error("aborted"));
        };
        const take = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        this.waiting.push(take);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}

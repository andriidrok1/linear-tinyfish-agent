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
  constructor(message: string, readonly code?: string) {
    super(message);
  }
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
  constructor(
    private apiKey: string,
    private fetchImpl: typeof fetch = fetch,
    private base = TINYFISH_BASE,
  ) {}

  private headers() {
    return { "X-API-Key": this.apiKey, "Content-Type": "application/json" };
  }

  private async fail(res: Response): Promise<never> {
    const body: any = await res.json().catch(() => ({}));
    throw new TinyFishError(body?.error?.message ?? `TinyFish HTTP ${res.status}`, body?.error?.code);
  }

  /** POST /v1/automation/run-sse and yield events until the stream ends. */
  async *runSse(req: RunRequest, signal?: AbortSignal): AsyncGenerator<TinyFishEvent> {
    const res = await this.fetchImpl(`${this.base}/v1/automation/run-sse`, {
      method: "POST",
      headers: { ...this.headers(), Accept: "text/event-stream" },
      body: JSON.stringify(req),
      signal,
    });
    if (!res.ok || !res.body) await this.fail(res);
    yield* parseSse(res.body!);
  }

  /** GET /v1/runs/{id}. Used after COMPLETE for num_of_steps, which the SSE event doesn't carry. */
  async getRun(runId: string): Promise<{ num_of_steps: number | null; started_at: string | null; finished_at: string | null }> {
    const res = await this.fetchImpl(`${this.base}/v1/runs/${encodeURIComponent(runId)}?screenshots=none&html=none`, {
      headers: this.headers(),
    });
    if (!res.ok) await this.fail(res);
    return res.json() as any;
  }

  async cancelRun(runId: string): Promise<void> {
    const res = await this.fetchImpl(`${this.base}/v1/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      headers: this.headers(),
    });
    if (!res.ok) await this.fail(res);
  }

  /** POST /v1/monitors, a Page Monitor (fetch). https://docs.tinyfish.ai/tinymonitor/api-reference */
  async createPageMonitor(input: { url: string; name: string; purpose: string; schedule_cron: string }): Promise<{ id: string }> {
    const res = await this.fetchImpl(`${this.base}/v1/monitors`, {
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
    if (!res.ok) await this.fail(res);
    const body: any = await res.json();
    return { id: body.monitor.id };
  }
}

/** Limits how many TinyAgent runs are open at once (pay-as-you-go accounts get 2). */
export class Semaphore {
  private waiting: (() => void)[] = [];
  constructor(private free: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}

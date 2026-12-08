import type { BugReport } from "./parse.js";
import { asReproResult, buildRunRequest, type CountryOutcome } from "./repro.js";
import type { RunRequest, TinyFishClient, TinyFishEvent } from "./tinyfish.js";

export type RunInfo = Awaited<ReturnType<TinyFishClient["getRun"]>>;

export interface CountryRun {
  outcome: CountryOutcome;
  request: RunRequest;
  /** The raw COMPLETE event, if TinyFish sent one. */
  complete?: Record<string, unknown>;
  /** The raw GET /v1/runs/{id} body, if it was read. */
  run?: RunInfo;
}

export interface RunCountryOptions {
  signal?: AbortSignal;
  now?: () => number;
  /** Called for every SSE event, COMPLETE included. Return false to stop reading the stream. */
  onEvent?: (ev: TinyFishEvent) => boolean | void | Promise<boolean | void>;
  onRunId?: (runId: string) => void;
  log?: (msg: string, err?: unknown) => void;
  /** Hard limit for the whole run, heartbeats or not. TinyFish's own cap is 10 min (agent_config). */
  timeoutMs?: number;
}

/** A bit over TinyFish's 10-minute max_duration_seconds, so normal runs finish on their own. */
export const RUN_TIMEOUT_MS = 12 * 60_000;

/**
 * Reads `iter` until it ends or `signal` aborts, even if the next event never comes.
 * An event that was already on its way when the read was abandoned goes to `onAbandoned`.
 */
async function* untilAborted<T>(iter: AsyncGenerator<T>, signal: AbortSignal, onAbandoned?: (value: T) => void): AsyncGenerator<T> {
  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(signal.reason ?? new Error("aborted"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
  aborted.catch(() => {});
  let pending: Promise<IteratorResult<T>> | undefined;
  try {
    for (;;) {
      pending = iter.next();
      const next = await Promise.race([pending, aborted]);
      pending = undefined;
      if (next.done) return;
      yield next.value;
    }
  } finally {
    if (pending) {
      pending.then((r) => !r.done && onAbandoned?.(r.value), () => {});
      void pending.finally(() => iter.return(undefined)).catch(() => {});
    } else {
      void iter.return(undefined).catch(() => {});
    }
  }
}

/**
 * One TinyFish run for one country: stream events, wait for COMPLETE, then read the step count.
 * Used by the Linear agent and by scripts/smoke.ts, so both send the same request.
 */
export async function runCountry(
  tinyfish: TinyFishClient,
  bug: BugReport,
  country: string,
  opts: RunCountryOptions = {},
): Promise<CountryRun> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const started = now();
  const request = buildRunRequest(bug, country);
  const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("timeout")), timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
  let runId: string | undefined;
  let complete: any;
  try {
    // A STARTED that shows up after Stop still reaches onRunId, so the caller can cancel that run.
    const late = (ev: TinyFishEvent) => ev.type === "STARTED" && opts.onRunId?.(ev.run_id as string);
    for await (const ev of untilAborted(tinyfish.runSse(request, signal), signal, late)) {
      if (ev.type === "STARTED") {
        runId = ev.run_id as string;
        opts.onRunId?.(runId);
      }
      const keepGoing = await opts.onEvent?.(ev);
      if (ev.type === "COMPLETE") {
        complete = ev;
        break;
      }
      if (keepGoing === false) break;
    }

    if (!complete) return { request, outcome: { country, runId, ok: false, error: "the stream ended before TinyFish sent COMPLETE" } };
    if (complete.status !== "COMPLETED") {
      const why = [complete.error, complete.help_message].filter(Boolean).join(" ");
      return {
        request,
        complete,
        outcome: { country, runId, ok: false, error: `run ${String(complete.status).toLowerCase()}${why ? `: ${why}` : ""}` },
      };
    }
    const result = asReproResult(complete.result);
    const { run, ...stats } = await runStats(tinyfish, runId, started, now, log);
    if (!result) {
      const error = `TinyFish returned an unexpected result: ${JSON.stringify(complete.result).slice(0, 300)}`;
      return { request, complete, run, outcome: { country, runId, ok: false, error, ...stats } };
    }
    return { request, complete, run, outcome: { country, runId, ok: true, result, ...stats } };
  } catch (err) {
    if (opts.signal?.aborted) return { request, complete, outcome: { country, runId, ok: false, error: "stopped by user" } };
    if (deadline.signal.aborted) {
      if (runId) await tinyfish.cancelRun(runId).catch((e) => log(`cancel ${runId} after timeout failed`, e));
      const error = `TinyFish sent no result after ${Math.round(timeoutMs / 60_000) || "<1"} min, so the run was cancelled`;
      return { request, complete, outcome: { country, runId, ok: false, error, durationMs: now() - started } };
    }
    return { request, complete, outcome: { country, runId, ok: false, error: err instanceof Error ? err.message : String(err) } };
  } finally {
    clearTimeout(timer);
  }
}

/** COMPLETE doesn't carry a step count, so ask GET /v1/runs/{id} for it. */
async function runStats(
  tinyfish: TinyFishClient,
  runId: string | undefined,
  started: number,
  now: () => number,
  log: (msg: string, err?: unknown) => void,
): Promise<{ steps: number | null; durationMs: number; run?: RunInfo }> {
  let durationMs = now() - started;
  if (!runId) return { steps: null, durationMs };
  try {
    const run = await tinyfish.getRun(runId);
    if (run.started_at && run.finished_at) durationMs = Date.parse(run.finished_at) - Date.parse(run.started_at);
    return { steps: run.num_of_steps ?? null, durationMs, run };
  } catch (e) {
    log(`could not read run ${runId}`, e);
    return { steps: null, durationMs };
  }
}

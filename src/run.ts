import type { BugReport } from "./parse.js";
import { codePoints } from "./text.js";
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
  /** See LATE_START_GRACE_MS. */
  lateStartGraceMs?: number;
  /**
   * Called when a run aborted before STARTED is being followed in the background to cancel it.
   * The promise settles once that is over, with what happened.
   */
  onLateCancel?: (done: Promise<LateCancel>) => void;
}

/**
 * How following a run aborted before STARTED ended: `cancelled` (STARTED came and the cancel went
 * through), `ended` (the stream finished without a run to cancel), `cancel_failed` (STARTED came
 * but the cancel call failed) or `gave_up` (no STARTED within the grace period, or the stream broke,
 * so a run may still be going on TinyFish).
 */
export type LateCancel = { status: "cancelled" | "cancel_failed"; runId: string } | { status: "ended" | "gave_up" };

/** A bit over TinyFish's 10-minute max_duration_seconds, so normal runs finish on their own. */
export const RUN_TIMEOUT_MS = 12 * 60_000;

/** How long a run aborted before STARTED keeps reading in the background to learn its id and cancel it. */
export const LATE_START_GRACE_MS = 15_000;

/**
 * Reads `iter` until it ends or `signal` aborts, even if the next event never comes.
 * A read that was still pending when the loop was abandoned goes to `onAbandoned`, which owns
 * the iterator from then on. Without a pending read the iterator is closed here.
 */
async function* untilAborted<T>(
  iter: AsyncGenerator<T>,
  signal: AbortSignal,
  onAbandoned: (pending: Promise<IteratorResult<T>> | undefined) => boolean,
): AsyncGenerator<T> {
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
    if (!onAbandoned(pending)) {
      if (pending) void pending.finally(() => iter.return(undefined)).catch(() => {});
      else void iter.return(undefined).catch(() => {});
    }
  }
}

/**
 * The POST that creates a run can't be taken back, so a run aborted before its STARTED event
 * would keep running (and billing) on TinyFish. Keep reading in the background until STARTED,
 * cancel that run, then close the stream. Gives up after `graceMs`.
 */
async function cancelWhenStarted(
  tinyfish: TinyFishClient,
  iter: AsyncGenerator<TinyFishEvent>,
  pending: Promise<IteratorResult<TinyFishEvent>> | undefined,
  close: AbortController,
  graceMs: number,
  log: (msg: string, err?: unknown) => void,
): Promise<LateCancel> {
  const timer = setTimeout(() => close.abort(new Error("gave up waiting for STARTED")), graceMs);
  try {
    let next = pending ?? iter.next();
    for (;;) {
      const r = await next;
      if (r.done || r.value.type === "COMPLETE") return { status: "ended" };
      if (r.value.type === "STARTED") {
        const runId = r.value.run_id as string;
        try {
          await tinyfish.cancelRun(runId);
          return { status: "cancelled", runId };
        } catch (e) {
          log(`cancel ${runId} after stop failed`, e);
          return { status: "cancel_failed", runId };
        }
      }
      next = iter.next();
    }
  } catch {
    // Grace over, or the stream broke: either way a run may still be going on TinyFish.
    return { status: "gave_up" };
  } finally {
    clearTimeout(timer);
    close.abort();
    void iter.return(undefined).catch(() => {});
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
  const close = new AbortController();
  let runId: string | undefined;
  let complete: any;
  try {
    // `signal` only stops our reading. The HTTP request has its own controller, so a STARTED that
    // arrives after Stop or the deadline can still be read and that run cancelled.
    const iter = tinyfish.runSse(request, close.signal);
    const onAbandoned = (pending: Promise<IteratorResult<TinyFishEvent>> | undefined) => {
      if (runId || !signal.aborted) return false;
      const done = cancelWhenStarted(tinyfish, iter, pending, close, opts.lateStartGraceMs ?? LATE_START_GRACE_MS, log);
      opts.onLateCancel?.(done);
      return true;
    };
    for await (const ev of untilAborted(iter, signal, onAbandoned)) {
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
      const error = `TinyFish returned an unexpected result: ${codePoints(JSON.stringify(complete.result) ?? "", 300)}`;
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

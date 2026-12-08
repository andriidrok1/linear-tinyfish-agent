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
  let runId: string | undefined;
  let complete: any;
  try {
    for await (const ev of tinyfish.runSse(request, opts.signal)) {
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
    return { request, complete, outcome: { country, runId, ok: false, error: err instanceof Error ? err.message : String(err) } };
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

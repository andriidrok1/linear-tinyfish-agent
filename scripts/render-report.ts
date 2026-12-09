// Re-renders the Linear response from a saved smoke run, without calling TinyFish.
//
//   npm run report -- smoke-out/<file>.json

import { readFileSync } from "node:fs";
import { formatAllFailed, formatReport } from "../src/report.js";
import { asReproResult, type CountryOutcome } from "../src/repro.js";
import { isMain } from "./is-main.js";

export function outcomesFromSmoke(record: any): { outcomes: CountryOutcome[]; wallMs?: number } {
  const outcomes: CountryOutcome[] = record.runs.map((r: any): CountryOutcome => {
    const result = r.complete?.status === "COMPLETED" ? asReproResult(r.complete.result) : undefined;
    const base = { country: r.country, runId: r.run_id ?? undefined, steps: r.num_of_steps, durationMs: r.duration_ms ?? undefined };
    return result ? { ...base, ok: true, result } : { ...base, ok: false, error: r.error ?? "no usable result" };
  });

  // Older records have no wall_ms: take the last event's timestamp.
  let wallMs: number | undefined = record.wall_ms ?? undefined;
  if (wallMs === undefined && record.started_at) {
    const last = Math.max(...record.runs.flatMap((r: any) => (r.events ?? []).map((e: any) => Date.parse(e.timestamp) || 0)));
    if (last > 0) wallMs = last - Date.parse(record.started_at);
  }
  return { outcomes, wallMs };
}

if (isMain(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error("Usage: npm run report -- smoke-out/<file>.json");
    process.exit(2);
  }
  const record = JSON.parse(readFileSync(file, "utf8"));
  const { outcomes, wallMs } = outcomesFromSmoke(record);
  const verifyFix = record.bug?.verifyFix === true;
  console.log(outcomes.every((o) => !o.ok) ? formatAllFailed(outcomes) : formatReport(outcomes, { wallMs, verifyFix }));
}

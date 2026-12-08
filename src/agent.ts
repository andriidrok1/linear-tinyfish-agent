import type { AgentLinear, PlanStep } from "./linear.js";
import { parseBugReport, parseCountries, readPromptContext, type BugReport } from "./parse.js";
import type { CountryOutcome } from "./repro.js";
import { flag, formatAllFailed, formatReport, verdictLabel } from "./report.js";
import { runCountry } from "./run.js";
import type { Semaphore, TinyFishClient } from "./tinyfish.js";

/** Per-country cap on `action` activities, so two countries stay under ~16 lines in the thread. */
export const MAX_ACTIONS_PER_COUNTRY = 8;

/**
 * Decides which TinyFish PROGRESS events become Linear `action` activities:
 * skips repeats of the last posted step, anything closer than `gapMs` to the previous post,
 * and everything after `maxPerKey` posts.
 */
export class ProgressThrottle {
  private last = new Map<string, { purpose: string; at: number; count: number }>();
  constructor(private gapMs = 2500, private maxPerKey = MAX_ACTIONS_PER_COUNTRY, private now = () => Date.now()) {}

  shouldPost(key: string, purpose: string): boolean {
    const prev = this.last.get(key);
    const at = this.now();
    if (prev && (prev.purpose === purpose || at - prev.at < this.gapMs || prev.count >= this.maxPerKey)) return false;
    this.last.set(key, { purpose, at, count: (prev?.count ?? 0) + 1 });
    return true;
  }
}

interface SessionState {
  bug: BugReport;
  issueLabel: string;
  countries: string[];
  running: boolean;
  /** Set by the Stop signal. After it, the session must not post anything else. */
  stopped: boolean;
  aborts: AbortController[];
  runIds: Set<string>;
}

export interface AgentDeps {
  tinyfish: TinyFishClient;
  semaphore: Semaphore;
  defaultCountries: string[];
  now?: () => number;
  progressGapMs?: number;
  log?: (msg: string, err?: unknown) => void;
}

const MONITOR_CRON = "0 9 * * *";

export class ReproAgent {
  private sessions = new Map<string, SessionState>();
  private now: () => number;
  private log: (msg: string, err?: unknown) => void;

  constructor(private deps: AgentDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((msg, err) => console.error(msg, err ?? ""));
  }

  /** Entry point for a verified AgentSessionEvent webhook payload. */
  async handle(payload: any, linear: AgentLinear): Promise<void> {
    const sessionId: string = payload.agentSession?.id;
    if (!sessionId) return;
    try {
      if (payload.action === "created") await this.onCreated(sessionId, payload, linear);
      else if (payload.action === "prompted") await this.onPrompted(sessionId, payload, linear);
    } catch (err) {
      this.log(`session ${sessionId} failed`, err);
      await linear
        .activity(sessionId, { type: "error", body: `Something broke on my side: ${errMessage(err)}` })
        .catch((e) => this.log("could not post error activity", e));
    }
  }

  private async onCreated(sessionId: string, payload: any, linear: AgentLinear) {
    // Linear marks the session unresponsive if nothing arrives within 10 s, so this goes first.
    await linear.activity(sessionId, { type: "thought", body: "Reading the bug report." });

    const issue = payload.agentSession.issue;
    const ctx = payload.promptContext ? readPromptContext(payload.promptContext) : undefined;
    const title = ctx?.title || issue?.title || "";
    const description = ctx?.description || issue?.description || "";
    const mention = [ctx?.comment, payload.agentSession.comment?.body].filter(Boolean).join("\n");
    const bug = parseBugReport(title, description, mention);

    if (!bug.url) {
      await linear.activity(sessionId, {
        type: "elicitation",
        body: "I couldn't find a URL in this issue. Which page should I open? Reply with the link (and optionally countries, e.g. `https://example.com/checkout DE US`).",
      });
      this.sessions.set(sessionId, this.newState(bug, issue?.identifier, []));
      return;
    }

    if (issue?.id) {
      await linear.moveToFirstStartedState(issue.id).catch((e) => this.log("could not move issue to started", e));
    }
    const countries = bug.countries.length ? bug.countries : this.deps.defaultCountries;
    const state = this.newState(bug, issue?.identifier, countries);
    this.sessions.set(sessionId, state);
    await this.reproduce(sessionId, state, linear);
  }

  private async onPrompted(sessionId: string, payload: any, linear: AgentLinear) {
    const act = payload.agentActivity ?? {};
    // Docs describe the message as agentActivity.body; the SDK's webhook type has it in content.body.
    const text: string = act.content?.body ?? act.body ?? "";
    let state = this.sessions.get(sessionId);

    if (act.signal === "stop") {
      const cancelled = await this.stop(state);
      await linear.activity(sessionId, {
        type: "response",
        body: cancelled ? `Stopped. Cancelled ${cancelled} TinyFish run(s).` : "Stopped. Nothing was running.",
      });
      return;
    }

    await linear.activity(sessionId, { type: "thought", body: "Got it." });

    if (!state) {
      // Server restarted since the session began: rebuild the bug report from the issue.
      const issue = await linear.sessionIssue(sessionId);
      if (!issue) throw new Error("this session isn't attached to an issue");
      state = this.newState(parseBugReport(issue.title, issue.description), issue.identifier, []);
      this.sessions.set(sessionId, state);
    }
    // A follow-up can supply the URL the first pass was missing.
    if (!state.bug.url) state.bug.url = text.match(/https?:\/\/\S+/)?.[0].replace(/[.,;:!?)]+$/, "");

    if (state.running) {
      await linear.activity(sessionId, { type: "response", body: "Still working on the current run. I'll post the verdict when it's done." });
      return;
    }

    if (/\b(watch|monitor|daily)\b/i.test(text)) return this.watch(sessionId, state, linear);

    const asked = parseCountries(text);
    const wantsRun = /\b(re-?run|retry|again|run|try)\b/i.test(text) || asked.length > 0 || /https?:\/\//.test(text);
    if (wantsRun && state.bug.url) {
      state.countries = asked.length ? asked : state.countries.length ? state.countries : this.deps.defaultCountries;
      return this.reproduce(sessionId, state, linear);
    }

    await linear.activity(sessionId, {
      type: "elicitation",
      body: state.bug.url
        ? 'I understand "rerun" (optionally with countries, e.g. "rerun JP GB"), "watch this daily", or Stop.'
        : "I still need the URL of the page to test.",
    });
  }

  private newState(bug: BugReport, identifier: string | undefined, countries: string[]): SessionState {
    return { bug, issueLabel: identifier ?? "issue", countries, running: false, stopped: false, aborts: [], runIds: new Set() };
  }

  private async reproduce(sessionId: string, state: SessionState, linear: AgentLinear) {
    const { bug, countries } = state;
    state.running = true;
    state.stopped = false;
    state.aborts = [];
    state.runIds.clear();

    const plan: PlanStep[] = [
      ...countries.map((c) => ({ content: `Reproduce in ${c}`, status: "pending" as const })),
      { content: "Post verdict", status: "pending" },
    ];
    // Plan updates replace the whole array, so send them one at a time in order.
    let planQueue = Promise.resolve();
    const pushPlan = () => {
      const snapshot = plan.map((p) => ({ ...p }));
      planQueue = planQueue.then(() => linear.setPlan(sessionId, snapshot)).catch((e) => this.log("plan update failed", e));
      return planQueue;
    };
    await pushPlan();

    await linear.activity(sessionId, {
      type: "thought",
      body: `Opening ${bug.url} in a real browser from ${countries.join(" and ")} with TinyFish. ${
        bug.steps.length ? `Following ${bug.steps.length} repro steps.` : "No numbered steps found, working from the title and description."
      }`,
    });

    const startedAt = this.now();
    const throttle = new ProgressThrottle(this.deps.progressGapMs, MAX_ACTIONS_PER_COUNTRY, this.now);
    try {
      const outcomes = await Promise.all(
        countries.map((country, i) =>
          this.deps.semaphore.run(async (): Promise<CountryOutcome> => {
            if (state.stopped) return { country, ok: false, error: "stopped by user" };
            plan[i].status = "inProgress";
            void pushPlan();
            const outcome = await this.runCountry(sessionId, state, country, linear, throttle);
            plan[i].status = outcome.ok ? "completed" : "canceled";
            void pushPlan();
            return outcome;
          }),
        ),
      );

      if (state.stopped) return;
      plan[plan.length - 1].status = "completed";
      await pushPlan();

      if (outcomes.every((o) => !o.ok)) {
        await linear.activity(sessionId, { type: "error", body: formatAllFailed(outcomes) });
      } else {
        await linear.activity(sessionId, { type: "response", body: formatReport(outcomes, { wallMs: this.now() - startedAt }) });
      }
    } finally {
      state.running = false;
    }
  }

  private async runCountry(
    sessionId: string,
    state: SessionState,
    country: string,
    linear: AgentLinear,
    throttle: ProgressThrottle,
  ): Promise<CountryOutcome> {
    const abort = new AbortController();
    state.aborts.push(abort);
    const { outcome } = await runCountry(this.deps.tinyfish, state.bug, country, {
      signal: abort.signal,
      now: this.now,
      log: this.log,
      onRunId: (id) => state.runIds.add(id),
      onEvent: async (ev) => {
        if (ev.type === "STREAMING_URL") {
          await linear
            .addExternalUrl(sessionId, `Live browser · ${country}`, ev.streaming_url as string)
            .catch((e) => this.log("could not add external URL", e));
        } else if (ev.type === "PROGRESS") {
          if (state.stopped) return false;
          const purpose = String(ev.purpose ?? "").trim();
          if (purpose && throttle.shouldPost(country, purpose)) {
            await linear
              .activity(sessionId, progressAction(country, purpose))
              .catch((e) => this.log("could not post progress", e));
          }
        }
        // STARTED is handled by onRunId; HEARTBEAT and anything unknown: ignore.
      },
    });
    if (outcome.ok) this.log(`${country}: ${verdictLabel(outcome)}`);
    return outcome;
  }

  private async stop(state: SessionState | undefined): Promise<number> {
    if (!state?.running) return 0;
    state.stopped = true;
    const ids = [...state.runIds];
    await Promise.all(ids.map((id) => this.deps.tinyfish.cancelRun(id).catch((e) => this.log(`cancel ${id} failed`, e))));
    state.aborts.forEach((a) => a.abort());
    return ids.length;
  }

  private async watch(sessionId: string, state: SessionState, linear: AgentLinear) {
    const { bug } = state;
    if (!bug.url) {
      await linear.activity(sessionId, { type: "elicitation", body: "Which URL should I watch?" });
      return;
    }
    const monitor = await this.deps.tinyfish.createPageMonitor({
      url: bug.url,
      name: `${state.issueLabel}: ${bug.title}`,
      purpose: `Changes related to this bug report: ${bug.title}. Reported behavior: ${bug.actual ?? "see title"}.`,
      schedule_cron: MONITOR_CRON,
    });
    await linear.activity(sessionId, {
      type: "response",
      body: [
        `Watching ${bug.url} every day at 09:00 UTC with a TinyFish Page Monitor.`,
        `Monitor id: \`${monitor.id}\``,
        "It compares the page content between checks and judges changes against this bug. It doesn't replay the repro steps, so reply \"rerun\" for a full browser check.",
        "Results are in the TinyFish dashboard (https://agent.tinyfish.ai/monitor). Each check costs $0.005.",
      ].join("\n\n"),
    });
  }
}

/**
 * A TinyFish PROGRESS purpose as a Linear `action`. Linear shows `action` then `parameter`
 * on one line, so this reads "🇺🇸 Extract pricing plans, prices, and availability info…".
 */
export function progressAction(country: string, purpose: string) {
  const text = purpose.replace(/\s+/g, " ").trim();
  const parameter = text.length > 80 ? `${text.slice(0, 79).replace(/[\s,;:.]+\S*$/, "")}…` : text;
  return { type: "action" as const, action: flag(country) || country, parameter };
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

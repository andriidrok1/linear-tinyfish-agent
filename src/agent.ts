import type { AgentLinear, PlanStep } from "./linear.js";
import { firstUrl, findCountries, isPrivateUrl, parseBugReport, readPromptContext, skippedNote, type BugReport } from "./parse.js";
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
  /** Undefined until the issue has been read. */
  bug?: BugReport;
  issueLabel: string;
  countries: string[];
  /** True from the moment the session's webhook arrives until its runs are done. */
  running: boolean;
  /** Set by Stop. After it, the session posts nothing but the Stop reply. */
  stopped: boolean;
  /** The last reply asked for a URL, so a bare URL (and countries) counts as "go". */
  waitingForUrl: boolean;
  monitorId?: string;
  aborts: AbortController[];
  runIds: Set<string>;
  /** Resolves once a session rebuilt after a restart has its issue loaded. */
  ready?: Promise<void>;
  /** The Linear client of the current run, for the shutdown notice. */
  linear?: AgentLinear;
  lastActive: number;
}

export interface AgentDeps {
  tinyfish: TinyFishClient;
  semaphore: Semaphore;
  defaultCountries: string[];
  now?: () => number;
  progressGapMs?: number;
  /** Per-run hard limit, passed to runCountry. */
  runTimeoutMs?: number;
  log?: (msg: string, err?: unknown) => void;
}

const MONITOR_CRON = "0 9 * * *";
const MONITOR_DASHBOARD = "https://agent.tinyfish.ai/monitor";
const SESSION_IDLE_MS = 24 * 3600_000;

/** Follow-ups only start paid work when they begin with one of these. */
const RUN_COMMAND = /^(re-?run|retry|run|try|check)\b/i;
const WATCH_COMMAND = /^(watch|monitor)\b/i;
const STOP_COMMAND = /^(stop|cancel)\b/i;

export const COMMANDS_HELP = [
  "I only start TinyFish runs on a command at the start of a reply:",
  "- `rerun`, optionally with countries and a URL: `rerun JP GB` or `rerun https://staging.example.com`",
  "- `watch this daily`: a daily TinyFish Page Monitor on the URL",
  "- `stop`: cancel the runs in progress",
].join("\n");

const PUBLIC_ONLY = "TinyFish's browser runs in the cloud, so it can only reach public URLs";

/** "@TinyFish rerun" -> "rerun". */
const stripMention = (text: string) => text.trim().replace(/^@\S+[\s,:]*/, "").trim();
const withoutUrls = (text: string) => text.replace(/<?https?:\/\/\S+/g, " ");

/** True when a reply is only a URL and/or countries, e.g. "https://a.com/checkout DE US". */
function isOnlyUrlAndCountries(text: string): boolean {
  if (!firstUrl(text)) return false;
  const rest = withoutUrls(text)
    .replace(/\b(united states|united kingdom|great britain|[a-z]{2}|canada|germany|france|japan|australia|britain|england|usa|and|in|from|on|at|the|please|here|it's|it is|is|use|try|this|page)\b/gi, " ")
    .replace(/[\s,.;:!?()<>\[\]&+-]+/g, "");
  return rest === "";
}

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
    this.pruneIdle();
    try {
      if (payload.action === "created") await this.onCreated(sessionId, payload, linear);
      else if (payload.action === "prompted") await this.onPrompted(sessionId, payload, linear);
    } catch (err) {
      this.log(`session ${sessionId} failed`, err);
      if (this.sessions.get(sessionId)?.stopped) return;
      await linear
        .activity(sessionId, { type: "error", body: `Something broke on my side: ${errMessage(err)}` })
        .catch((e) => this.log("could not post error activity", e));
    }
  }

  /**
   * Cancels every TinyFish run in flight and tells each session why (SIGTERM, Ctrl-C, tsx reload).
   * Returns how many sessions were interrupted.
   */
  async shutdown(): Promise<number> {
    const running = [...this.sessions.entries()].filter(([, s]) => s.running && !s.stopped);
    await Promise.all(
      running.map(async ([sessionId, state]) => {
        await this.stop(state);
        await state.linear
          ?.activity(sessionId, { type: "error", body: 'The server restarted, so the TinyFish run was cancelled. Reply "rerun" to start it again.' })
          .catch((e) => this.log("could not post shutdown notice", e));
      }),
    );
    return running.length;
  }

  private async onCreated(sessionId: string, payload: any, linear: AgentLinear) {
    // Registered before any await, so a Stop in the first second finds the session.
    const issue = payload.agentSession.issue;
    const state = this.newState(issue?.identifier);
    state.running = true;
    state.linear = linear;
    this.sessions.set(sessionId, state);

    try {
      // Linear marks the session unresponsive if nothing arrives within 10 s, so this goes first.
      await this.post(state, sessionId, linear, { type: "thought", body: "Reading the bug report." });

      const ctx = payload.promptContext ? readPromptContext(payload.promptContext) : undefined;
      const title = ctx?.title || issue?.title || "";
      const description = ctx?.description || issue?.description || "";
      // Only the comment that mentioned the agent, not the rest of the thread.
      const mention = payload.agentSession.comment?.body || ctx?.comment || "";
      this.setBug(state, parseBugReport(title, description, mention));
      const bug = state.bug!;

      if (!bug.url) {
        state.waitingForUrl = true;
        await this.post(state, sessionId, linear, {
          type: "elicitation",
          body: bug.privateUrl
            ? `${PUBLIC_ONLY}, and ${bug.privateUrl} is local or on a private network. Reply with a public URL (staging is fine), optionally with countries, e.g. \`https://staging.example.com/checkout DE US\`.`
            : "I couldn't find a URL in this issue. Which page should I open? Reply with the link (and optionally countries, e.g. `https://example.com/checkout DE US`).",
        });
        return;
      }

      if (issue?.id && !state.stopped) {
        await linear.moveToFirstStartedState(issue.id).catch((e) => this.log("could not move issue to started", e));
      }
      await this.reproduce(sessionId, state, linear, bug.skippedCountries ?? []);
    } finally {
      state.running = false;
    }
  }

  private async onPrompted(sessionId: string, payload: any, linear: AgentLinear) {
    const act = payload.agentActivity ?? {};
    // Docs describe the message as agentActivity.body; the SDK's webhook type has it in content.body.
    const text = stripMention(String(act.content?.body ?? act.body ?? ""));
    let state = this.sessions.get(sessionId);

    if (act.signal === "stop" || STOP_COMMAND.test(text)) {
      const { wasRunning, cancelled } = await this.stop(state);
      const lines = [
        !wasRunning ? "Stopped. Nothing was running." : cancelled ? `Stopped. Cancelled ${cancelled} TinyFish run(s).` : "Stopped before any TinyFish run reported in.",
      ];
      if (state?.monitorId) lines.push(`The daily monitor \`${state.monitorId}\` keeps running; delete it in the TinyFish dashboard (${MONITOR_DASHBOARD}).`);
      await linear.activity(sessionId, { type: "response", body: lines.join(" ") });
      return;
    }

    if (!state) {
      // Server restarted since the session began: rebuild the bug report from the issue.
      state = this.newState(undefined);
      const s = state;
      s.ready = (async () => {
        const issue = await linear.sessionIssue(sessionId);
        if (!issue) throw new Error("this session isn't attached to an issue");
        s.issueLabel = issue.identifier;
        this.setBug(s, parseBugReport(issue.title, issue.description));
        s.waitingForUrl = !s.bug!.url;
      })();
      this.sessions.set(sessionId, s);
    }
    state.lastActive = this.now();
    const stillWorking = () =>
      linear.activity(sessionId, { type: "thought", body: "Still working on the current run. I'll post the verdict when it's done." });
    if (state.running) return stillWorking();
    if (state.ready) {
      try {
        await state.ready;
      } catch (err) {
        this.sessions.delete(sessionId); // try the rebuild again next time
        throw err;
      }
      if (state.running) return stillWorking(); // another reply started a run while the issue loaded
    }
    // From here to `state.running = true` there is no await, so two quick replies can't both start runs.
    const bug = state.bug!;

    if (WATCH_COMMAND.test(text)) return this.watch(sessionId, state, linear);

    const bareReply = state.waitingForUrl && isOnlyUrlAndCountries(text);
    const isRun = RUN_COMMAND.test(text) || bareReply;
    if (!isRun) {
      await linear.activity(
        sessionId,
        state.waitingForUrl || !bug.url
          ? { type: "elicitation", body: `I still need a public URL to test. Reply with just the link, or \`run <url> [countries]\`.\n\n${COMMANDS_HELP}` }
          : { type: "response", body: COMMANDS_HELP },
      );
      return;
    }

    // A URL in the command replaces the stored one ("rerun on https://staging...").
    const url = firstUrl(text);
    if (url && isPrivateUrl(url)) {
      await linear.activity(sessionId, { type: "elicitation", body: `${PUBLIC_ONLY}, and ${url} is local or on a private network. Send a public URL.` });
      return;
    }
    if (url) bug.url = url;
    if (!bug.url) {
      state.waitingForUrl = true;
      await linear.activity(sessionId, { type: "elicitation", body: "Which page should I open? Reply with the link, e.g. `https://example.com/checkout DE US`." });
      return;
    }

    const asked = findCountries(withoutUrls(text), bareReply);
    if (asked.skipped.length && !asked.codes.length) {
      await linear.activity(sessionId, { type: "response", body: `${skippedNote(asked.skipped)} Nothing was run. Try \`rerun DE\` or \`rerun JP GB\`.` });
      return;
    }
    if (asked.codes.length) state.countries = asked.codes;

    // Claimed synchronously, so a second "rerun" right behind this one gets "still working".
    state.running = true;
    state.stopped = false;
    state.waitingForUrl = false;
    state.linear = linear;
    try {
      await this.reproduce(sessionId, state, linear, asked.skipped);
    } finally {
      state.running = false;
    }
  }

  private newState(identifier: string | undefined): SessionState {
    return {
      issueLabel: identifier ?? "issue",
      countries: this.deps.defaultCountries,
      running: false,
      stopped: false,
      waitingForUrl: false,
      aborts: [],
      runIds: new Set(),
      lastActive: this.now(),
    };
  }

  /** The issue's own countries win over the defaults, in every path that builds a session. */
  private setBug(state: SessionState, bug: BugReport) {
    state.bug = bug;
    state.countries = bug.countries.length ? bug.countries : this.deps.defaultCountries;
  }

  private pruneIdle() {
    const cutoff = this.now() - SESSION_IDLE_MS;
    for (const [id, s] of this.sessions) if (!s.running && s.lastActive < cutoff) this.sessions.delete(id);
  }

  /** Posts unless the session was stopped. Every activity after Stop goes through here. */
  private async post(state: SessionState, sessionId: string, linear: AgentLinear, content: Parameters<AgentLinear["activity"]>[1]) {
    if (state.stopped) return;
    await linear.activity(sessionId, content);
  }

  private async reproduce(sessionId: string, state: SessionState, linear: AgentLinear, skipped: string[]) {
    const bug = state.bug!;
    const countries = state.countries;
    if (state.stopped) return;
    state.running = true;
    state.aborts = [];
    state.runIds.clear();
    state.lastActive = this.now();

    const plan: PlanStep[] = [
      ...countries.map((c) => ({ content: `Reproduce in ${c}`, status: "pending" as const })),
      { content: "Post verdict", status: "pending" },
    ];
    // Plan updates replace the whole array, so send them one at a time in order.
    let planQueue = Promise.resolve();
    const pushPlan = () => {
      const snapshot = plan.map((p) => ({ ...p }));
      planQueue = planQueue
        .then(() => (state.stopped ? undefined : linear.setPlan(sessionId, snapshot)))
        .catch((e) => this.log("plan update failed", e));
      return planQueue;
    };
    await pushPlan();

    await this.post(state, sessionId, linear, {
      type: "thought",
      body: [
        `Opening ${bug.url} in a real browser from ${countries.join(" and ")} with TinyFish.`,
        bug.steps.length ? `Following ${bug.steps.length} repro steps.` : "No numbered steps found, working from the title and description.",
        skippedNote(skipped),
      ]
        .filter(Boolean)
        .join(" "),
    });

    const startedAt = this.now();
    const throttle = new ProgressThrottle(this.deps.progressGapMs, MAX_ACTIONS_PER_COUNTRY, this.now);
    let toldWaiting = false;
    const outcomes = await Promise.all(
      countries.map((country, i) => {
        if (this.deps.semaphore.full && !toldWaiting) {
          toldWaiting = true;
          void this.post(state, sessionId, linear, {
            type: "thought",
            body: "Waiting for a free TinyFish slot: other runs are using this account's concurrency limit.",
          }).catch((e) => this.log("could not post waiting thought", e));
        }
        return this.deps.semaphore.run(async (): Promise<CountryOutcome> => {
          if (state.stopped) return { country, ok: false, error: "stopped by user" };
          plan[i].status = "inProgress";
          void pushPlan();
          const outcome = await this.runCountry(sessionId, state, country, linear, throttle);
          plan[i].status = outcome.ok ? "completed" : "canceled";
          void pushPlan();
          return outcome;
        });
      }),
    );

    if (state.stopped) return;
    plan[plan.length - 1].status = "completed";
    await pushPlan();

    if (outcomes.every((o) => !o.ok)) {
      await this.post(state, sessionId, linear, { type: "error", body: formatAllFailed(outcomes) });
    } else {
      await this.post(state, sessionId, linear, { type: "response", body: formatReport(outcomes, { wallMs: this.now() - startedAt }) });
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
    const { outcome } = await runCountry(this.deps.tinyfish, state.bug!, country, {
      signal: abort.signal,
      now: this.now,
      log: this.log,
      timeoutMs: this.deps.runTimeoutMs,
      onRunId: (id) => {
        state.runIds.add(id);
        // A run that reports in after Stop is cancelled right away.
        if (state.stopped) void this.deps.tinyfish.cancelRun(id).catch((e) => this.log(`cancel ${id} failed`, e));
      },
      onEvent: async (ev) => {
        if (state.stopped) return false;
        if (ev.type === "STREAMING_URL") {
          await linear
            .addExternalUrl(sessionId, `Live browser · ${country}`, ev.streaming_url as string)
            .catch((e) => this.log("could not add external URL", e));
        } else if (ev.type === "PROGRESS") {
          const purpose = String(ev.purpose ?? "").trim();
          if (purpose && throttle.shouldPost(country, purpose)) {
            await this.post(state, sessionId, linear, progressAction(country, purpose)).catch((e) => this.log("could not post progress", e));
          }
        }
        // STARTED is handled by onRunId; HEARTBEAT and anything unknown: ignore.
      },
    });
    if (outcome.ok) this.log(`${country}: ${verdictLabel(outcome)}`);
    return outcome;
  }

  private async stop(state: SessionState | undefined): Promise<{ wasRunning: boolean; cancelled: number }> {
    if (!state?.running) return { wasRunning: false, cancelled: 0 };
    state.stopped = true;
    const ids = [...state.runIds];
    state.aborts.forEach((a) => a.abort());
    await Promise.all(ids.map((id) => this.deps.tinyfish.cancelRun(id).catch((e) => this.log(`cancel ${id} failed`, e))));
    return { wasRunning: true, cancelled: ids.length };
  }

  private async watch(sessionId: string, state: SessionState, linear: AgentLinear) {
    const bug = state.bug!;
    if (!bug.url) {
      state.waitingForUrl = true;
      await linear.activity(sessionId, { type: "elicitation", body: "Which URL should I watch? Send the link first, then `watch this daily`." });
      return;
    }
    const howToDelete = `To stop it, delete monitor \`${state.monitorId}\` in the TinyFish dashboard (${MONITOR_DASHBOARD}).`;
    if (state.monitorId) {
      await linear.activity(sessionId, { type: "response", body: `Already watching ${bug.url} in this thread. ${howToDelete}` });
      return;
    }
    state.monitorId = "(being created)"; // a second "watch" in the meantime is refused too
    let monitor: { id: string };
    try {
      monitor = await this.deps.tinyfish.createPageMonitor({
        url: bug.url,
        name: `${state.issueLabel}: ${bug.title}`,
        purpose: `Changes related to this bug report: ${bug.title}. Reported behavior: ${bug.actual ?? "see title"}.`,
        schedule_cron: MONITOR_CRON,
      });
    } catch (err) {
      state.monitorId = undefined;
      throw err;
    }
    state.monitorId = monitor.id;
    await linear.activity(sessionId, {
      type: "response",
      body: [
        `Watching ${bug.url} every day at 09:00 UTC with a TinyFish Page Monitor.`,
        `Monitor id: \`${monitor.id}\``,
        "It compares the page content between checks and judges changes against this bug. It doesn't replay the repro steps, so reply \"rerun\" for a full browser check.",
        `Results are in the TinyFish dashboard (${MONITOR_DASHBOARD}). Each check costs $0.005. To stop it, delete the monitor there.`,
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

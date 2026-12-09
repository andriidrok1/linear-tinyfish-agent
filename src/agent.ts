import type { AgentLinear, ExternalUrl, PlanStep } from "./linear.js";
import { watchLabel, type LiveBoards } from "./live.js";
import { firstUrl, findCountries, isPrivateUrl, parseBugReport, readPromptContext, skippedNote, stripCountries, type BugReport } from "./parse.js";
import type { CountryOutcome } from "./repro.js";
import { flag, formatAllFailed, formatReport, verdictLabel } from "./report.js";
import { runCountry, type LateCancel } from "./run.js";
import { codePoints, cpLength, logError, plainText } from "./text.js";
import { TinyFishError, type Semaphore, type TinyFishClient } from "./tinyfish.js";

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

/**
 * One piece of work a session started (the first check, or a rerun). Stop and shutdown detach it
 * from the session, and from then on everything it does is a no-op: no posts, no plan updates.
 */
interface RunCtx {
  abort: AbortController;
  runIds: Set<string>;
  plan?: PlanStep[];
  planQueue: Promise<void>;
  /** This run's live-browser links. They replace the previous run's in the session. */
  links: ExternalUrl[];
  /** The "Watch live" board of this run and its link, which goes first in the session's links. */
  liveToken?: string;
  liveLink?: ExternalUrl;
  linkQueue: Promise<void>;
  /** Settles when every country of this run has returned (after Stop, right after the abort). */
  work?: Promise<unknown>;
  /** Cancels of runs that reported in after Stop or shutdown, still going on in the background. */
  lateCancels: Promise<LateCancel>[];
}

interface SessionState {
  /** Undefined until the issue has been read. */
  bug?: BugReport;
  issueLabel: string;
  countries: string[];
  /** True from the moment the session's webhook arrives until its runs are done or Stop. */
  running: boolean;
  /** Set by Stop. After it, the session posts nothing but the Stop reply until the next command. */
  stopped: boolean;
  /** The work in progress. A run whose ctx is no longer this one was stopped and stays quiet. */
  current?: RunCtx;
  /** The last reply asked for a URL, so a bare URL (and countries) counts as "go". */
  waitingForUrl: boolean;
  monitorId?: string;
  /** Countries this server has run for the session, for the report's "rerun XX" hint. */
  tested: Set<string>;
  /** A "watch" is creating the monitor right now. */
  creatingMonitor?: boolean;
  /** Resolves once a session rebuilt after a restart has its issue loaded. */
  ready?: Promise<void>;
  /** The Linear client of the current run, for the shutdown notice. */
  linear?: AgentLinear;
  lastActive: number;
  /** The Linear workspace, for dropping its sessions when the app is uninstalled there. */
  organizationId?: string;
}

export interface AgentDeps {
  tinyfish: TinyFishClient;
  semaphore: Semaphore;
  defaultCountries: string[];
  now?: () => number;
  progressGapMs?: number;
  /** Per-run hard limit, passed to runCountry. */
  runTimeoutMs?: number;
  /** How long a run stopped before STARTED is followed to cancel it. Passed to runCountry. */
  lateStartGraceMs?: number;
  log?: (msg: string, err?: unknown) => void;
  /** The "Watch live" page: boards are fed from here and served by the server at `${baseUrl}/live/<token>`. */
  live?: { boards: LiveBoards; baseUrl: string };
}

const MONITOR_CRON = "0 9 * * *";
const MONITOR_DASHBOARD = "https://agent.tinyfish.ai/monitor";
const RUNS_DASHBOARD = "https://agent.tinyfish.ai";
/** Monitor names are shown in TinyFish's dashboard; a long issue title is cut. */
const MAX_MONITOR_NAME = 120;
const SESSION_IDLE_MS = 24 * 3600_000;

/** Follow-ups only start paid work on a command. These always are one... */
const RERUN_COMMAND = /^(re-?run|retry)\b/i;
/** ...these only when nothing but countries, URLs and filler follows ("run it again from JP"). */
const SOFT_RUN_COMMAND = /^(run|check|try)\b/i;
const RUN_FILLER = /\b(again|in|from|on|at|for|with|please|pls|it|this|that|the|page|site|url|link|and|now|once more|one more time)\b/gi;
const WATCH_COMMAND = /^(watch|monitor)\b/i;
/** "verify", "verify the fix on prod from AU": a run in verify-fix mode, from then on for the session. */
const VERIFY_COMMAND = /^verify\b/i;
const STOP_COMMAND = /^(stop|cancel)\b/i;

export const COMMANDS_HELP = [
  "I only start TinyFish runs on a command at the start of a reply:",
  "- `rerun`, optionally with countries and a URL: `rerun JP GB` or `rerun https://staging.example.com`",
  "- `verify the fix`, optionally with countries: checks that a shipped fix is live (`verify the fix in AU`)",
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

/**
 * "rerun", "retry DE", "run it again from JP", "check https://staging.x.com" start a run;
 * "Try not to spam us", "Run into the same thing on mobile", "check back tomorrow?" don't.
 */
export function isRunCommand(text: string): boolean {
  if (RERUN_COMMAND.test(text)) return true;
  const verb = SOFT_RUN_COMMAND.exec(text);
  if (!verb) return false;
  const rest = stripCountries(withoutUrls(text.slice(verb[0].length)))
    .replace(RUN_FILLER, " ")
    .replace(/[\s,.;:!?()<>\[\]&+-]+/g, "");
  return rest === "";
}

export class ReproAgent {
  private sessions = new Map<string, SessionState>();
  private now: () => number;
  private log: (msg: string, err?: unknown) => void;

  constructor(private deps: AgentDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? logError;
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
        const stopped = await this.stop(sessionId, state);
        // Runs that report in late are cancelled in the background; wait for that before saying so.
        const late = await this.settleLateCancels(stopped.ctx);
        const unsure = stopped.failed + late.unsure;
        const cancelled = stopped.cancelled + late.cancelled;
        const body = unsure
          ? `The server restarted while this check was running, and I couldn't confirm that ${unsure} TinyFish run(s) were cancelled; they may run to the end and cost steps. Check ${RUNS_DASHBOARD}. Reply "rerun" to start the check again.`
          : cancelled
            ? 'The server restarted, so the TinyFish run was cancelled. Reply "rerun" to start it again.'
            : 'The server restarted, so this check stopped before it finished. Reply "rerun" to start it again.';
        await state.linear?.activity(sessionId, { type: "error", body }).catch((e) => this.log("could not post shutdown notice", e));
      }),
    );
    // Sessions stopped earlier may still be cancelling a late run.
    await Promise.all([...this.lateCancelsInFlight]);
    return running.length;
  }

  /** Cancels still in flight right now, from every session. For tests and shutdown logs. */
  get pendingLateCancels(): number {
    return this.lateCancelsInFlight.size;
  }
  private lateCancelsInFlight = new Set<Promise<LateCancel>>();

  /** Waits for the run's countries to return and for the late cancels they started. */
  private async settleLateCancels(ctx: RunCtx | undefined): Promise<{ cancelled: number; unsure: number }> {
    if (!ctx) return { cancelled: 0, unsure: 0 };
    await ctx.work;
    const results = await Promise.all(ctx.lateCancels);
    return {
      cancelled: results.filter((r) => r.status === "cancelled").length,
      unsure: results.filter((r) => r.status === "cancel_failed" || r.status === "gave_up").length,
    };
  }

  private trackLateCancel(ctx: RunCtx, done: Promise<LateCancel>) {
    const p = done.catch((): LateCancel => ({ status: "gave_up" }));
    ctx.lateCancels.push(p);
    this.lateCancelsInFlight.add(p);
    void p.finally(() => this.lateCancelsInFlight.delete(p));
  }

  /**
   * The app was uninstalled from a workspace: forget its sessions and stop their TinyFish runs.
   * Nothing is posted to Linear, since the token no longer works. Returns how many sessions went.
   */
  async dropOrganization(organizationId: string): Promise<number> {
    const gone = [...this.sessions.entries()].filter(([, s]) => s.organizationId === organizationId);
    for (const [id] of gone) this.sessions.delete(id);
    await Promise.all(gone.map(([id, state]) => this.stop(id, state, { quiet: true })));
    return gone.length;
  }

  private async onCreated(sessionId: string, payload: any, linear: AgentLinear) {
    // Registered before any await, so a Stop in the first second finds the session.
    const issue = payload.agentSession.issue;
    const state = this.newState(issue?.identifier, payload.organizationId);
    this.sessions.set(sessionId, state);
    const ctx = this.claim(state, linear);

    try {
      // Linear marks the session unresponsive if nothing arrives within 10 s, so this goes first.
      await this.post(state, ctx, sessionId, linear, { type: "thought", body: "Reading the bug report." });

      const prompt = payload.promptContext ? readPromptContext(payload.promptContext) : undefined;
      const title = prompt?.title || issue?.title || "";
      const description = prompt?.description || issue?.description || "";
      // Only the comment that mentioned the agent, not the rest of the thread.
      const mention = payload.agentSession.comment?.body || prompt?.comment || "";
      this.setBug(state, parseBugReport(title, description, mention));
      const bug = state.bug!;

      if (!bug.url) {
        state.waitingForUrl = true;
        await this.post(state, ctx, sessionId, linear, {
          type: "elicitation",
          body: bug.privateUrl
            ? `${PUBLIC_ONLY}, and ${bug.privateUrl} is local or on a private network. Reply with a public URL (staging is fine), optionally with countries, e.g. \`https://staging.example.com/checkout DE US\`.`
            : "I couldn't find a URL in this issue. Which page should I open? Reply with the link (and optionally countries, e.g. `https://example.com/checkout DE US`).",
        });
        return;
      }

      if (issue?.id && this.live(state, ctx)) {
        await linear.moveToFirstStartedState(issue.id).catch((e) => this.log("could not move issue to started", e));
      }
      await this.reproduce(sessionId, state, ctx, linear, bug.skippedCountries ?? []);
    } catch (err) {
      if (this.live(state, ctx)) throw err; // a stopped run's errors aren't news
    } finally {
      this.release(state, ctx);
    }
  }

  private async onPrompted(sessionId: string, payload: any, linear: AgentLinear) {
    const act = payload.agentActivity ?? {};
    // Docs describe the message as agentActivity.body; the SDK's webhook type has it in content.body.
    const text = stripMention(String(act.content?.body ?? act.body ?? ""));
    let state = this.sessions.get(sessionId);

    if (act.signal === "stop" || STOP_COMMAND.test(text)) {
      const { wasRunning, cancelled, failed } = await this.stop(sessionId, state);
      const lines = [
        !wasRunning
          ? "Stopped. Nothing was running."
          : cancelled
            ? `Stopped. Cancelled ${cancelled} TinyFish run(s).`
            : failed
              ? "Stopped."
              : "Stopped before any TinyFish run reported in.",
      ];
      if (failed) lines.push(`Couldn't cancel ${failed} TinyFish run(s); they may run to the end (${RUNS_DASHBOARD}).`);
      if (state?.monitorId) lines.push(`The daily monitor \`${state.monitorId}\` keeps running; delete it in the TinyFish dashboard (${MONITOR_DASHBOARD}).`);
      await linear.activity(sessionId, { type: "response", body: lines.join(" ") });
      return;
    }

    if (!state) {
      // Server restarted since the session began: rebuild the bug report from the issue.
      state = this.newState(undefined, payload.organizationId);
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
    // Only a run that will still post its verdict may answer with a thought: a session must end on a response.
    const stillWorking = () =>
      state!.stopped
        ? linear.activity(sessionId, { type: "response", body: 'The last run was stopped. Reply "rerun" to start a new one.' })
        : linear.activity(sessionId, { type: "thought", body: "Still working on the current run. I'll post the verdict when it's done." });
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
    const verify = VERIFY_COMMAND.test(text);
    const isRun = verify || isRunCommand(text) || bareReply;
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
      state.waitingForUrl = true; // so a bare public URL in the next reply counts as the answer
      await linear.activity(sessionId, { type: "elicitation", body: `${PUBLIC_ONLY}, and ${url} is local or on a private network. Send a public URL.` });
      return;
    }
    if (url) bug.url = url;
    if (verify) bug.verifyFix = true;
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
    const ctx = this.claim(state, linear);
    state.waitingForUrl = false;
    try {
      await this.reproduce(sessionId, state, ctx, linear, asked.skipped);
    } catch (err) {
      if (this.live(state, ctx)) throw err;
    } finally {
      this.release(state, ctx);
    }
  }

  /** Marks the session busy with a new piece of work. Any older, stopped run stays detached. */
  private claim(state: SessionState, linear: AgentLinear): RunCtx {
    const ctx: RunCtx = {
      abort: new AbortController(),
      runIds: new Set(),
      planQueue: Promise.resolve(),
      links: [],
      linkQueue: Promise.resolve(),
      lateCancels: [],
    };
    state.current = ctx;
    state.running = true;
    state.stopped = false;
    state.linear = linear;
    return ctx;
  }

  private release(state: SessionState, ctx: RunCtx) {
    if (state.current !== ctx) return; // Stop already let go of it, and a newer run may own the session
    state.current = undefined;
    state.running = false;
  }

  /** False once Stop or shutdown detached this run. */
  private live(state: SessionState, ctx: RunCtx): boolean {
    return state.current === ctx && !state.stopped;
  }

  private newState(identifier: string | undefined, organizationId: string | undefined): SessionState {
    return {
      organizationId,
      issueLabel: identifier ?? "issue",
      countries: this.deps.defaultCountries,
      running: false,
      stopped: false,
      waitingForUrl: false,
      tested: new Set(),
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

  /** Posts unless this run was stopped. Every activity a run makes goes through here. */
  private async post(state: SessionState, ctx: RunCtx, sessionId: string, linear: AgentLinear, content: Parameters<AgentLinear["activity"]>[1]) {
    if (!this.live(state, ctx)) return;
    await linear.activity(sessionId, content);
  }

  /**
   * Plan updates replace the whole array, so they go out one at a time in order. A stopped run
   * sends nothing, except the final update from `cancelPlan` (`force`).
   */
  private pushPlan(state: SessionState, ctx: RunCtx, sessionId: string, linear: AgentLinear, force = false): Promise<void> {
    if (!ctx.plan) return ctx.planQueue;
    const snapshot = ctx.plan.map((p) => ({ ...p }));
    ctx.planQueue = ctx.planQueue
      // The forced final update is skipped if a newer run has already put up its own plan.
      .then(() => ((force ? !state.current : this.live(state, ctx)) ? linear.setPlan(sessionId, snapshot) : undefined))
      .catch((e) => this.log("plan update failed", e));
    return ctx.planQueue;
  }

  /**
   * Sets the session's links: "Watch live" first, then one per country. Linear replaces the whole
   * list, so updates go out in order and a slow one can't overwrite a newer, longer list.
   */
  private pushLinks(state: SessionState, ctx: RunCtx, sessionId: string, linear: AgentLinear): Promise<void> {
    const links = [...(ctx.liveLink ? [ctx.liveLink] : []), ...ctx.links];
    ctx.linkQueue = ctx.linkQueue
      .then(() => (this.live(state, ctx) ? linear.setExternalUrls(sessionId, links) : undefined))
      .catch((e) => this.log("could not set external URLs", e));
    return ctx.linkQueue;
  }

  private async reproduce(sessionId: string, state: SessionState, ctx: RunCtx, linear: AgentLinear, skipped: string[]) {
    const bug = state.bug!;
    const countries = state.countries;
    if (!this.live(state, ctx)) return;
    state.lastActive = this.now();

    const plan: PlanStep[] = [
      ...countries.map((c) => ({ content: `${bug.verifyFix ? "Verify fix" : "Reproduce"} in ${c}`, status: "pending" as const })),
      { content: "Post verdict", status: "pending" },
    ];
    ctx.plan = plan;
    const pushPlan = () => this.pushPlan(state, ctx, sessionId, linear);
    await pushPlan();

    const live = this.deps.live;
    if (live) {
      ctx.liveToken = live.boards.create({ title: bug.title, countries, verifyFix: bug.verifyFix });
      ctx.liveLink = { label: watchLabel(countries), url: `${live.baseUrl.replace(/\/+$/, "")}/live/${ctx.liveToken}` };
      void this.pushLinks(state, ctx, sessionId, linear);
    }
    try {
      await this.runAll(sessionId, state, ctx, linear, skipped);
    } finally {
      // Every country normally has its card by now; this closes the board on errors too.
      if (ctx.liveToken) live?.boards.done(ctx.liveToken, "The check ended before this country finished");
    }
  }

  private async runAll(sessionId: string, state: SessionState, ctx: RunCtx, linear: AgentLinear, skipped: string[]) {
    const bug = state.bug!;
    const countries = state.countries;
    const plan = ctx.plan!;
    const pushPlan = () => this.pushPlan(state, ctx, sessionId, linear);

    await this.post(state, ctx, sessionId, linear, {
      type: "thought",
      body: [
        bug.verifyFix
          ? `Verify fix: opening ${bug.url} in a real browser from ${countries.join(" and ")} with TinyFish to check the fix is live.`
          : `Opening ${bug.url} in a real browser from ${countries.join(" and ")} with TinyFish.`,
        bug.steps.length
          ? `Following ${bug.steps.length} ${bug.verifyFix ? "steps from the bug report" : "repro steps"}.`
          : "No numbered steps found, working from the title and description.",
        skippedNote(skipped),
        ctx.liveLink ? `Watch all countries side by side: ${ctx.liveLink.url}` : "",
      ]
        .filter(Boolean)
        .join(" "),
    });

    const startedAt = this.now();
    const throttle = new ProgressThrottle(this.deps.progressGapMs, MAX_ACTIONS_PER_COUNTRY, this.now);
    let toldWaiting = false;
    const work = Promise.all(
      countries.map((country, i) => {
        if (this.deps.semaphore.full && !toldWaiting) {
          toldWaiting = true;
          void this.post(state, ctx, sessionId, linear, {
            type: "thought",
            body: "Waiting for a free TinyFish slot: other runs are using this account's concurrency limit.",
          }).catch((e) => this.log("could not post waiting thought", e));
        }
        const stopped: CountryOutcome = { country, ok: false, error: "stopped by user" };
        // Stop aborts ctx.abort, which also takes this country out of the semaphore queue.
        return this.deps.semaphore
          .run(async (): Promise<CountryOutcome> => {
            if (!this.live(state, ctx)) return stopped;
            plan[i].status = "inProgress";
            void pushPlan();
            const outcome = await this.runCountry(sessionId, state, ctx, country, linear, throttle);
            if (ctx.liveToken && this.live(state, ctx)) this.deps.live?.boards.finish(ctx.liveToken, outcome);
            plan[i].status = outcome.ok ? "completed" : "canceled";
            void pushPlan();
            return outcome;
          }, ctx.abort.signal)
          .catch((err) => {
            if (ctx.abort.signal.aborted) return stopped;
            throw err;
          });
      }),
    );
    ctx.work = work.catch(() => {});
    const outcomes = await work;

    if (!this.live(state, ctx)) return;
    plan[plan.length - 1].status = "completed";
    await pushPlan();

    // After a restart `tested` starts empty, so the issue's own countries are kept out of the hint too.
    const alsoTried = [...state.tested, ...bug.countries];
    for (const o of outcomes) state.tested.add(o.country);
    if (outcomes.every((o) => !o.ok)) {
      await this.post(state, ctx, sessionId, linear, { type: "error", body: formatAllFailed(outcomes) });
    } else {
      await this.post(state, ctx, sessionId, linear, { type: "response", body: formatReport(outcomes, { wallMs: this.now() - startedAt, alsoTried, verifyFix: bug.verifyFix }) });
    }
  }

  private async runCountry(
    sessionId: string,
    state: SessionState,
    ctx: RunCtx,
    country: string,
    linear: AgentLinear,
    throttle: ProgressThrottle,
  ): Promise<CountryOutcome> {
    const { outcome } = await runCountry(this.deps.tinyfish, state.bug!, country, {
      signal: ctx.abort.signal,
      now: this.now,
      log: this.log,
      timeoutMs: this.deps.runTimeoutMs,
      lateStartGraceMs: this.deps.lateStartGraceMs,
      onRunId: (id) => {
        ctx.runIds.add(id);
        // A run that reports in after Stop is cancelled right away.
        if (!this.live(state, ctx)) {
          this.trackLateCancel(
            ctx,
            this.deps.tinyfish.cancelRun(id).then(
              (): LateCancel => ({ status: "cancelled", runId: id }),
              (e): LateCancel => {
                this.log(`cancel ${id} failed`, e);
                return { status: "cancel_failed", runId: id };
              },
            ),
          );
        }
      },
      onLateCancel: (done) => this.trackLateCancel(ctx, done),
      onEvent: async (ev) => {
        if (!this.live(state, ctx)) return false;
        if (ev.type === "STREAMING_URL") {
          ctx.links.push({ label: `Live browser · ${country}`, url: ev.streaming_url as string });
          if (ctx.liveToken) this.deps.live?.boards.streaming(ctx.liveToken, country, ev.streaming_url);
          await this.pushLinks(state, ctx, sessionId, linear);
        } else if (ev.type === "PROGRESS") {
          const purpose = String(ev.purpose ?? (ev as { action?: unknown }).action ?? "").trim();
          if (ctx.liveToken) this.deps.live?.boards.progress(ctx.liveToken, country, purpose);
          if (purpose && throttle.shouldPost(country, purpose)) {
            await this.post(state, ctx, sessionId, linear, progressAction(country, purpose)).catch((e) => this.log("could not post progress", e));
          }
        }
        // STARTED is handled by onRunId; HEARTBEAT and anything unknown: ignore.
      },
    });
    if (outcome.ok) this.log(`${country}: ${verdictLabel(outcome, state.bug!.verifyFix)}`);
    return outcome;
  }

  /**
   * Detaches the work in progress right away, so the session is free for the next command even
   * while that work is still queued for a TinyFish slot. Cancels the runs that reported in and
   * leaves a final plan with the unfinished steps canceled.
   */
  private async stop(
    sessionId: string,
    state: SessionState | undefined,
    opts: { quiet?: boolean } = {},
  ): Promise<{ wasRunning: boolean; cancelled: number; failed: number; ctx?: RunCtx }> {
    const ctx = state?.current;
    if (!state?.running || !ctx) return { wasRunning: false, cancelled: 0, failed: 0 };
    state.stopped = true;
    state.current = undefined;
    state.running = false;
    ctx.abort.abort(new Error("stopped by user"));
    const ids = [...ctx.runIds];
    const ok = await Promise.all(
      ids.map((id) =>
        this.deps.tinyfish.cancelRun(id).then(
          () => true,
          (e) => {
            this.log(`cancel ${id} failed`, e);
            return false;
          },
        ),
      ),
    );
    if (ctx.liveToken) this.deps.live?.boards.done(ctx.liveToken, "Stopped before it finished");
    if (ctx.plan && state.linear && !opts.quiet) {
      for (const step of ctx.plan) if (step.status !== "completed") step.status = "canceled";
      await this.pushPlan(state, ctx, sessionId, state.linear, true);
    }
    const cancelled = ok.filter(Boolean).length;
    return { wasRunning: true, cancelled, failed: ids.length - cancelled, ctx };
  }

  private async watch(sessionId: string, state: SessionState, linear: AgentLinear) {
    const bug = state.bug!;
    if (!bug.url) {
      state.waitingForUrl = true;
      await linear.activity(sessionId, { type: "elicitation", body: "Which URL should I watch? Send the link first, then `watch this daily`." });
      return;
    }
    if (state.creatingMonitor) {
      await linear.activity(sessionId, {
        type: "response",
        body: `A monitor for ${bug.url} is being created right now. Its id will be posted in this thread when it's ready.`,
      });
      return;
    }
    if (state.monitorId) {
      await linear.activity(sessionId, {
        type: "response",
        body: `Already watching ${bug.url} in this thread. To stop it, delete monitor \`${state.monitorId}\` in the TinyFish dashboard (${MONITOR_DASHBOARD}).`,
      });
      return;
    }
    state.creatingMonitor = true; // a second "watch" in the meantime gets the reply above
    let monitor: { id: string };
    try {
      monitor = await this.deps.tinyfish.createPageMonitor({
        url: bug.url,
        name: codePoints(plainText(`${state.issueLabel}: ${bug.title}`).replace(/\s+/g, " ").trim(), MAX_MONITOR_NAME),
        purpose: `Changes related to this bug report: ${bug.title}. Reported behavior: ${bug.actual ?? "see title"}.`,
        schedule_cron: MONITOR_CRON,
      });
    } catch (err) {
      // TinyFish's own words (402 carries an Add money link) are the whole story, not a bug on our side.
      if (!(err instanceof TinyFishError)) throw err;
      this.log("monitor creation failed", err);
      await linear.activity(sessionId, { type: "error", body: `Couldn't create the monitor. ${err.message}` });
      return;
    } finally {
      state.creatingMonitor = false;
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
  const text = plainText(purpose).replace(/\s+/g, " ").trim();
  const parameter = cpLength(text) > 80 ? `${codePoints(text, 79).replace(/[\s,;:.]+\S*$/, "")}…` : text;
  return { type: "action" as const, action: flag(country) || country, parameter };
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// The "Watch live" page: every country of one check side by side, each with TinyFish's live
// browser (view-only) and the step it is on. State lives in memory, keyed by a random token that
// is the only way to find it, and goes away 2 h after the check is done.

import { randomBytes } from "node:crypto";
import { flag, fmtCost, statusOf, verdictBadge } from "./report.js";
import { countryName, type CountryOutcome } from "./repro.js";
import { codePoints, cpLength, plainText } from "./text.js";

export const LIVE_LIMITS = {
  /** Steps kept per country; older ones drop off the top. */
  steps: 50,
  /** Boards kept at once; the oldest goes first. */
  sessions: 200,
  /** How long a finished board stays readable. */
  keepAfterDoneMs: 2 * 3600_000,
  /** A board nobody finished (crash, lost promise) still goes away after this. */
  maxAgeMs: 6 * 3600_000,
  stepChars: 200,
  titleChars: 200,
  summaryChars: 300,
};

/** 16 random bytes as base64url: 22 characters, 128 bits. */
export const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
export const newLiveToken = () => randomBytes(16).toString("base64url");

export type LiveStatus = "starting" | "running" | "done" | "failed";

export interface LiveCountry {
  country: string;
  name: string;
  flag: string;
  status: LiveStatus;
  streamingUrl?: string;
  /** `at` is ms since the board started. */
  steps: { at: number; text: string }[];
  /** Set when the country is done. `key` is the verdict for colouring, `label` the same badge as the Linear report. */
  verdict?: { key: string; label: string };
  summary?: string;
  stepsCount?: number | null;
  cost?: string;
  durationMs?: number;
  error?: string;
}

export interface LiveSnapshot {
  title: string;
  verifyFix: boolean;
  /** ms since the board started, by the server's clock, so the page's timer doesn't trust the viewer's. */
  elapsedMs: number;
  finished: boolean;
  countries: LiveCountry[];
}

interface Board {
  title: string;
  verifyFix: boolean;
  startedAt: number;
  finishedAt?: number;
  countries: Map<string, LiveCountry>;
}

/** Text from the web or TinyFish's model, as one short plain line. Escaping happens where it's shown. */
const line = (s: unknown, max: number) => {
  const t = plainText(String(s ?? "")).replace(/\s+/g, " ").trim();
  return cpLength(t) > max ? `${codePoints(t, max - 1).trimEnd()}…` : t;
};

/** Only https links go to the page; anything else from the stream is dropped. */
function safeUrl(u: unknown): string | undefined {
  try {
    const url = new URL(String(u));
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export class LiveBoards {
  private boards = new Map<string, Board>();
  constructor(private now: () => number = Date.now) {}

  /** A new board for one check. Returns its token. */
  create(input: { title: string; countries: string[]; verifyFix?: boolean }): string {
    this.prune();
    while (this.boards.size >= LIVE_LIMITS.sessions) this.boards.delete(this.boards.keys().next().value!);
    const token = newLiveToken();
    const countries = new Map<string, LiveCountry>();
    for (const c of input.countries) countries.set(c, { country: c, name: countryName(c).replace(/^the /, ""), flag: flag(c), status: "starting", steps: [] });
    this.boards.set(token, { title: line(input.title, LIVE_LIMITS.titleChars), verifyFix: !!input.verifyFix, startedAt: this.now(), countries });
    return token;
  }

  private country(token: string, country: string): LiveCountry | undefined {
    const c = this.boards.get(token)?.countries.get(country);
    return c && (c.status === "starting" || c.status === "running") ? c : undefined;
  }

  streaming(token: string, country: string, url: unknown) {
    const c = this.country(token, country);
    if (!c) return;
    c.streamingUrl = safeUrl(url) ?? c.streamingUrl;
    c.status = "running";
  }

  progress(token: string, country: string, text: unknown) {
    const c = this.country(token, country);
    const t = line(text, LIVE_LIMITS.stepChars);
    if (!c || !t || c.steps.at(-1)?.text === t) return;
    c.status = "running";
    c.steps.push({ at: this.now() - this.boards.get(token)!.startedAt, text: t });
    if (c.steps.length > LIVE_LIMITS.steps) c.steps.splice(0, c.steps.length - LIVE_LIMITS.steps);
  }

  finish(token: string, outcome: CountryOutcome) {
    const board = this.boards.get(token);
    const c = this.country(token, outcome.country);
    if (!board || !c) return;
    const key = statusOf(outcome);
    c.status = key === "failed" ? "failed" : "done";
    c.verdict = { key, label: verdictBadge(outcome, board.verifyFix) };
    c.stepsCount = outcome.steps ?? null;
    c.cost = typeof outcome.steps === "number" ? fmtCost(outcome.steps) : undefined;
    c.durationMs = outcome.durationMs;
    if (outcome.ok && outcome.result) c.summary = line(outcome.result.summary || outcome.result.observed, LIVE_LIMITS.summaryChars);
    else c.error = line(outcome.error || "no result returned", LIVE_LIMITS.summaryChars);
  }

  /** The check is over (verdict posted, Stop, or every run failed). Countries still open are marked failed. */
  done(token: string, why = "Stopped before it finished") {
    const board = this.boards.get(token);
    if (!board || board.finishedAt !== undefined) return;
    for (const c of board.countries.values()) {
      if (c.status === "starting" || c.status === "running") {
        c.status = "failed";
        c.verdict = { key: "failed", label: "⚠️ Stopped" };
        c.error = why;
      }
    }
    board.finishedAt = this.now();
  }

  /** What GET /live/<token>/state.json returns, or undefined for an unknown or expired token. */
  snapshot(token: string): LiveSnapshot | undefined {
    if (!TOKEN_RE.test(token)) return undefined;
    this.prune();
    const b = this.boards.get(token);
    if (!b) return undefined;
    return {
      title: b.title,
      verifyFix: b.verifyFix,
      elapsedMs: (b.finishedAt ?? this.now()) - b.startedAt,
      finished: b.finishedAt !== undefined,
      countries: [...b.countries.values()].map((c) => ({ ...c, steps: c.steps.map((s) => ({ ...s })) })),
    };
  }

  get size() {
    return this.boards.size;
  }

  private prune() {
    const t = this.now();
    for (const [token, b] of this.boards) {
      if ((b.finishedAt !== undefined && t - b.finishedAt > LIVE_LIMITS.keepAfterDoneMs) || t - b.startedAt > LIVE_LIMITS.maxAgeMs) this.boards.delete(token);
    }
  }
}

/** "Watch live (US + AU)", or just "Watch live" for more than 3 countries. */
export const watchLabel = (countries: string[]) => (countries.length && countries.length <= 3 ? `Watch live (${countries.join(" + ")})` : "Watch live");

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** JSON that is safe inside a <script> element: no "</script>", no "<!--". */
const scriptJson = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/** Only TinyFish's stream hosts may be framed, and nothing else external is loaded. */
export function liveCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "frame-src https://*.tinyfish.io",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export const LIVE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export function notFoundPage(nonce: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Not found</title>
<style nonce="${nonce}">body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d12;color:#c9cfdb;font:16px/1.5 system-ui,sans-serif}div{max-width:30rem;padding:2rem;text-align:center}h1{font-size:20px;color:#fff;margin:0 0 .5rem}</style>
<div><h1>This live view isn't available</h1><p>The link is wrong, or the check finished more than 2 hours ago. The verdict is in the Linear issue.</p></div></html>`;
}

/**
 * The live page. The state is in the page from the start (as JSON in a script element, so text from
 * the web is never parsed as HTML), and the script polls state.json every second until every
 * country is done. Everything the script shows goes through textContent.
 */
export function livePage(token: string, snap: LiveSnapshot, nonce: string): string {
  const title = `TinyFish · ${snap.title}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<style nonce="${nonce}">${CSS}</style></head>
<body><header><div class="brand"><span class="dot"></span><span>TinyFish</span><span class="sep">·</span><h1 id="title">${esc(snap.title)}</h1></div><div class="meta"><span id="live" class="live">LIVE</span><span id="timer" class="timer">0:00</span></div></header>
<main id="grid" class="grid n${Math.min(snap.countries.length, 4)}"></main>
<script id="state" type="application/json" nonce="${nonce}">${scriptJson(snap)}</script>
<script nonce="${nonce}">const STATE_URL=${scriptJson(`/live/${token}/state.json`)};${JS}</script></body></html>`;
}

const CSS = `
*{box-sizing:border-box}html,body{margin:0;height:100%}
body{background:#0b0d12;color:#e6e9ef;font:16px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;display:flex;flex-direction:column;overflow:hidden}
header{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:18px 28px;border-bottom:1px solid #1c212c}
.brand{display:flex;align-items:center;gap:10px;min-width:0;font-size:22px;font-weight:600}
.brand .dot{width:12px;height:12px;border-radius:50%;background:#5b8cff;box-shadow:0 0 12px #5b8cff}
.brand .sep{color:#4b5263}
h1{font-size:22px;font-weight:500;margin:0;color:#c9cfdb;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.meta{display:flex;align-items:center;gap:14px;flex:none}
.live{font-size:13px;font-weight:700;letter-spacing:.12em;color:#ff5d5d;padding:4px 10px;border:1px solid #5a2a2a;border-radius:999px}
.live.off{color:#7d8597;border-color:#2a2f3a}
.timer{font:600 22px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#fff;min-width:4.5ch;text-align:right}
.grid{flex:1;display:grid;gap:20px;padding:20px 28px 24px;min-height:0}
.grid.n1{grid-template-columns:minmax(0,min(1100px,calc((100vh - 340px) * 1.6)));justify-content:center}
.grid.n2{grid-template-columns:repeat(2,minmax(0,1fr))}
.grid.n3{grid-template-columns:repeat(3,minmax(0,1fr))}
.grid.n4{grid-template-columns:repeat(auto-fit,minmax(420px,1fr));overflow:auto}
.col{display:flex;flex-direction:column;min-height:0;min-width:0;background:#11141b;border:1px solid #1c212c;border-radius:14px;overflow:hidden}
.colhead{display:flex;align-items:center;gap:12px;padding:14px 18px}
.flag{font-size:28px;line-height:1}
.cname{font-size:20px;font-weight:600;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.chip{font-size:13px;font-weight:600;padding:4px 10px;border-radius:999px;background:#1d2230;color:#aab2c3;white-space:nowrap}
.chip.running{background:#14284d;color:#8fb3ff}
.chip.reproduced{background:#3d1d24;color:#ffb3b3}
.chip.not_reproduced{background:#173322;color:#7ee0a1}
.chip.expected_behavior{background:#1b2a44;color:#a9c6ff}
.chip.unclear{background:#3a3218;color:#ffe08a}
.chip.failed{background:#3a2a1a;color:#ffc58a}
.open{font-size:13px;color:#8fb3ff;text-decoration:none;white-space:nowrap}
.open:hover{text-decoration:underline}
.stage{position:relative;aspect-ratio:16/10;background:#07090d;border-top:1px solid #1c212c;border-bottom:1px solid #1c212c;flex:none}
.stage iframe{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff}
.shield{position:absolute;inset:0;cursor:not-allowed}
.placeholder{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;color:#8a93a6;font-size:20px;text-align:center;padding:24px}
.spinner{width:34px;height:34px;border:3px solid #263044;border-top-color:#5b8cff;border-radius:50%;animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.hint{position:absolute;left:0;right:0;bottom:0;padding:6px 12px;font-size:12px;color:#6c7486;background:linear-gradient(transparent,#07090dcc);pointer-events:none}
.card{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;gap:18px;padding:32px 36px;background:radial-gradient(circle at 30% 20%,#18202f,#0b0e14)}
.badge{align-self:flex-start;font-size:30px;font-weight:700;padding:10px 18px;border-radius:12px;background:#1d2230}
.badge.reproduced{background:#3d1d24;color:#ffb3b3}
.badge.not_reproduced{background:#173322;color:#8ff0b0}
.badge.expected_behavior{background:#1b2a44;color:#a9c6ff}
.badge.unclear{background:#3a3218;color:#ffe08a}
.badge.failed{background:#3a2a1a;color:#ffc58a}
.summary{font-size:24px;line-height:1.35;color:#f2f4f8}
.stats{display:flex;gap:28px;color:#8a93a6;font-size:16px}
.stats b{display:block;color:#fff;font-size:22px;font-weight:600}
.now{padding:16px 18px 10px}
.nowlabel{font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#6c7486;margin-bottom:6px}
.current{font-size:26px;line-height:1.3;font-weight:600;color:#fff;min-height:2.6em;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.history{list-style:none;margin:0;padding:0 18px 14px;overflow-y:auto;flex:1;min-height:0;mask-image:linear-gradient(#000 70%,transparent)}
.history li{display:flex;gap:12px;padding:5px 0;color:#9aa3b5;font-size:15px;border-top:1px solid #171b24}
.history time{font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;color:#5d6578;flex:none}
@media (max-width:900px){body{overflow:auto}.grid.n2,.grid.n3,.grid.n4{grid-template-columns:1fr}}
`;

const JS = `
const el=(t,c,txt)=>{const e=document.createElement(t);if(c)e.className=c;if(txt!=null)e.textContent=String(txt);return e};
const mmss=ms=>{const s=Math.max(0,Math.floor(ms/1000));return Math.floor(s/60)+":"+String(s%60).padStart(2,"0")};
const STATUS={starting:"Starting",running:"Running",done:"Done",failed:"Failed"};
const okUrl=u=>{try{const x=new URL(u);return x.protocol==="https:"?x.href:null}catch(e){return null}};
const frameable=u=>{try{return /(^|\\.)tinyfish\\.io$/.test(new URL(u).hostname)}catch(e){return false}};
const grid=document.getElementById("grid");
let state=JSON.parse(document.getElementById("state").textContent);
let base={elapsed:state.elapsedMs,at:performance.now()};
const cols=new Map();
function col(c){
  let v=cols.get(c.country);if(v)return v;
  const root=el("section","col");
  const head=el("div","colhead");
  const open=el("a","open","open ↗");open.target="_blank";open.rel="noopener noreferrer";open.hidden=true;
  const chip=el("span","chip");
  head.append(el("span","flag",c.flag||""),el("span","cname",c.name||c.country),chip,open);
  const stage=el("div","stage");
  const now=el("div","now");now.append(el("div","nowlabel","Now"),el("div","current"));
  const hist=el("ol","history");
  root.append(head,stage,now,hist);grid.append(root);
  v={root,chip,open,stage,label:now.firstChild,current:now.lastChild,hist,url:null,mode:null,n:-1};cols.set(c.country,v);return v;
}
function stageFor(v,c){
  const finished=c.status==="done"||c.status==="failed";
  const url=okUrl(c.streamingUrl);
  const mode=finished?"card":url?"frame:"+url:"wait";
  if(v.mode===mode)return;v.mode=mode;v.stage.replaceChildren();
  if(finished){
    const card=el("div","card");
    const key=(c.verdict&&c.verdict.key)||"failed";
    card.append(el("div","badge "+key,(c.verdict&&c.verdict.label)||"Done"));
    card.append(el("div","summary",c.summary||c.error||""));
    const stats=el("div","stats");
    const stat=(k,val)=>{const d=el("div",null,k);d.prepend(el("b",null,val));stats.append(d)};
    if(c.stepsCount!=null)stat("steps",c.stepsCount);if(c.cost)stat("cost",c.cost);if(c.durationMs!=null)stat("time",mmss(c.durationMs));
    if(stats.childElementCount)card.append(stats);v.stage.append(card);
  }else if(url&&frameable(url)){
    const f=el("iframe");f.src=url;f.title="Live browser, "+(c.name||c.country);f.setAttribute("sandbox","allow-scripts allow-same-origin");f.referrerPolicy="no-referrer";f.tabIndex=-1;
    v.stage.append(f,el("div","shield"),el("div","hint","View only. Blank? Use open ↗"));
  }else{
    const p=el("div","placeholder");
    if(url)p.append(el("div",null,"The live browser opens in a new tab"),el("div",null,"open ↗"));
    else p.append(el("div","spinner"),el("div",null,"Starting browser in "+(c.name||c.country)+"…"));
    v.stage.append(p);
  }
}
function render(){
  document.getElementById("title").textContent=state.title;
  for(const c of state.countries){
    const v=col(c);
    const finished=c.status==="done"||c.status==="failed";
    v.chip.className="chip "+(finished?((c.verdict&&c.verdict.key)||c.status):c.status);
    v.chip.textContent=c.status==="done"||c.status==="failed"?((c.verdict&&c.verdict.label)||STATUS[c.status]):STATUS[c.status]||c.status;
    const url=okUrl(c.streamingUrl);
    if(url){v.open.href=url;v.open.hidden=false}
    stageFor(v,c);
    const steps=c.steps||[];const last=steps[steps.length-1];
    v.label.textContent=(finished?"Last step":"Now")+(last?" · "+mmss(last.at):"");
    v.current.textContent=last?last.text:(c.status==="starting"?"Waiting for the first step…":finished?"No steps reported":"");
    if(v.n!==steps.length){
      v.n=steps.length;v.hist.replaceChildren();
      for(let i=steps.length-2;i>=0;i--){const li=el("li");li.append(el("time",null,mmss(steps[i].at)),el("span",null,steps[i].text));v.hist.append(li)}
    }
  }
  const live=document.getElementById("live");
  live.textContent=state.finished?"DONE":"LIVE";live.className="live"+(state.finished?" off":"");
}
function tick(){document.getElementById("timer").textContent=mmss(state.finished?state.elapsedMs:base.elapsed+(performance.now()-base.at))}
const allDone=()=>state.finished||state.countries.every(c=>c.status==="done"||c.status==="failed");
async function poll(){
  try{
    const r=await fetch(STATE_URL,{cache:"no-store",credentials:"omit"});
    if(r.ok){state=await r.json();base={elapsed:state.elapsedMs,at:performance.now()};render()}
    else if(r.status===404){state.finished=true;render();return}
  }catch(e){}
  if(allDone()){tick();return}
  setTimeout(poll,1000);
}
render();tick();setInterval(()=>{if(!allDone())tick()},250);
if(!allDone())setTimeout(poll,1000);
`;

import { BlockList, isIP } from "node:net";
import { codePoints, cpLength } from "./text.js";
/** Countries TinyFish's proxy_config.country_code accepts (OpenAPI enum for /v1/automation/run-sse). */
export const SUPPORTED_COUNTRIES = ["US", "GB", "CA", "DE", "FR", "JP", "AU"] as const;

const isSupported = (code: string) => (SUPPORTED_COUNTRIES as readonly string[]).includes(code);

/** Names people write, mapped to the code TinyFish takes. */
const COUNTRY_NAMES: Record<string, string> = {
  "united states": "US", usa: "US", "u.s.": "US", "u.s.a.": "US",
  "united kingdom": "GB", "great britain": "GB", britain: "GB", england: "GB", "u.k.": "GB",
  canada: "CA", germany: "DE", france: "FR", japan: "JP", australia: "AU",
};

/**
 * Places people ask for that TinyFish has no proxy in. Only these get the "skipped" note;
 * an upper-case two-letter word that isn't here (IT, IN, NO) is just a word.
 */
const UNSUPPORTED_NAMES = [
  "Brazil", "Mexico", "India", "China", "Spain", "Italy", "Netherlands", "Poland", "Ukraine", "Russia",
  "South Korea", "Korea", "Singapore", "Sweden", "Switzerland", "Ireland", "New Zealand", "Argentina",
  "Indonesia", "Turkey", "Europe", "EU",
];
const UNSUPPORTED_CODES: Record<string, string> = {
  BR: "Brazil", MX: "Mexico", ES: "Spain", NL: "Netherlands", PL: "Poland", UA: "Ukraine", RU: "Russia",
  KR: "South Korea", SG: "Singapore", SE: "Sweden", CH: "Switzerland", IE: "Ireland", NZ: "New Zealand",
  CN: "China", EU: "EU",
};

export const COUNTRY_NOTE_PREFIX = `TinyFish proxies cover ${SUPPORTED_COUNTRIES.join(" ")}`;

/** "TinyFish proxies cover US GB CA DE FR JP AU; skipped Brazil, EU", or "" when nothing was skipped. */
export const skippedNote = (skipped: string[]) => (skipped.length ? `${COUNTRY_NOTE_PREFIX}; skipped ${skipped.join(", ")}.` : "");

export interface CountryMatch {
  /** Supported codes, in the order they appear. */
  codes: string[];
  /** Places named that TinyFish can't proxy, for a visible note. */
  skipped: string[];
}

/** Words after which a lower-case code like "de" is meant as a country ("rerun de", "from jp"). */
const LOWER_TRIGGER = /\b(?:re-?run|retry|run|try|check|in|from)\s+$/i;

/**
 * Finds countries in free text: upper-case ISO codes ("DE, US"), "UK", English names
 * ("Germany", "the UK"), and lower-case codes right after rerun/in/from or after another country
 * ("rerun de fr"). With `anyCase` (a "Countries:" section) lower-case codes always count.
 * A lone lower-case "us" in a sentence doesn't count.
 */
export function findCountries(text: string, anyCase = false): CountryMatch {
  const found: { code?: string; skip?: string; at: number; end: number }[] = [];
  for (const m of text.matchAll(/\b[A-Za-z]{2}\b/g)) {
    const at = m.index!;
    const raw = m[0];
    const upper = raw.toUpperCase();
    const isUpper = raw === upper;
    if (!isUpper && raw !== raw.toLowerCase()) continue; // "Us", "De": a word
    if (/[.\-]/.test(text[at + 2] ?? "") && /[A-Za-z]/.test(text[at + 3] ?? "")) continue; // "u.s.", "DE-DE"
    if (!isUpper && !anyCase) {
      const before = text.slice(0, at);
      const prev = found.at(-1);
      const afterCountry = prev && /^\s*(,|and|&)?\s*$/i.test(text.slice(prev.end, at));
      if (!LOWER_TRIGGER.test(before) && !afterCountry) continue;
    }
    const code = upper === "UK" ? "GB" : upper;
    if (isSupported(code)) found.push({ code, at, end: at + 2 });
    else if (UNSUPPORTED_CODES[code]) found.push({ skip: UNSUPPORTED_CODES[code], at, end: at + 2 });
  }
  const lower = text.toLowerCase();
  const nameRe = (name: string) => new RegExp(`(?<![\\w.])${name.toLowerCase().replace(/\./g, "\\.")}(?![\\w])`, "g");
  for (const [name, code] of Object.entries(COUNTRY_NAMES)) {
    for (const m of lower.matchAll(nameRe(name))) found.push({ code, at: m.index!, end: m.index! + name.length });
  }
  for (const name of UNSUPPORTED_NAMES) {
    if (name === "EU") continue; // matched above as a code
    for (const m of lower.matchAll(nameRe(name))) found.push({ skip: name, at: m.index!, end: m.index! + name.length });
  }
  found.sort((a, b) => a.at - b.at);
  const codes = [...new Set(found.flatMap((f) => (f.code ? [f.code] : [])))];
  // "South Korea" also matches "Korea": keep the longest name at each spot.
  const skipped = [...new Set(found.filter((f) => f.skip && !found.some((g) => g !== f && g.at <= f.at && g.end >= f.end && g.end - g.at > f.end - f.at)).map((f) => f.skip!))];
  return { codes, skipped };
}

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const COUNTRY_WORDS = [
  ...SUPPORTED_COUNTRIES, "UK", ...Object.keys(UNSUPPORTED_CODES),
  ...Object.keys(COUNTRY_NAMES), ...UNSUPPORTED_NAMES,
].sort((a, b) => b.length - a.length);
const COUNTRY_WORDS_RE = new RegExp(`(?<![\\w.])(?:${COUNTRY_WORDS.map(escapeRe).join("|")})(?![\\w])`, "gi");

/** Removes every country code or name findCountries knows, in any case: "rerun in Japan and uk" -> "rerun in  and ". */
export const stripCountries = (text: string) => text.replace(COUNTRY_WORDS_RE, " ");

export const parseCountries = (text: string, anyCase = false) => findCountries(text, anyCase).codes;

export interface BugReport {
  title: string;
  url?: string;
  steps: string[];
  expected?: string;
  actual?: string;
  /** Countries named in the issue or the mention, in order. Empty means "use defaults". */
  countries: string[];
  /** Countries named that TinyFish can't proxy (Brazil, EU). */
  skippedCountries?: string[];
  /** The issue description as written (trimmed, capped), for TinyFish when sections are missing. */
  description?: string;
  /** Text of the comment that mentioned the agent. */
  note?: string;
  /** A URL we refused because TinyFish can't reach it (localhost, private network). */
  privateUrl?: string;
  /** Verify-fix mode: the bug was fixed and TinyFish checks that the fix is live. See isVerifyRequest. */
  verifyFix?: boolean;
  /** The issue's "Fixed in" section (PR link, release), for the goal. */
  fixedIn?: string;
}

type Section = "url" | "steps" | "expected" | "actual" | "countries" | "fix";

const SECTION_LABELS: [Section, RegExp][] = [
  [
    "steps",
    /^(steps( to reproduce( the (bug|behaviou?r|issue|problem))?)?|to reproduce|repro( steps)?|reproduction( steps)?|how to reproduce|str)$/i,
  ],
  ["expected", /^expected( behaviou?r| results?| outcome)?$/i],
  ["actual", /^(actual|observed|current|what happens)( behaviou?r| results?| outcome)?$/i],
  ["url", /^(url|link|page|site|where)$/i],
  ["countries", /^(countries|country|regions?|locations?|test from|geo|(countries|regions) to test( from)?|test countries)$/i],
  ["fix", /^(fix|fixed|fixed in|fixed by|fix pr|resolved in|resolved by)$/i],
];

/** Sections that hold one short value. They end at the first blank line after it. */
const ONE_PARAGRAPH: Section[] = ["url", "countries", "fix"];

/** "verify the fix", "verify on prod", "verify fix is live", "verify that it's fixed in production". */
const VERIFY_PHRASE = /\bverify\b(?:\W+[\w']+){0,4}?\W+(?:fix|fixes|fixed|prod|production|live)\b/i;
const VERIFY_WORD = /\bverify\b/i;
const PR_LINK = /https?:\/\/(?:www\.)?(?:github\.com\/[^/\s]+\/[^/\s]+\/pull|gitlab\.com\/\S+\/-\/merge_requests)\/\d+/i;

/**
 * Verify-fix mode, one rule with two ways in:
 * - the mention comment or the title says "verify" followed within a few words by fix/fixed/prod/production/live
 *   ("@TinyFish verify the fix", "verify on prod");
 * - or the issue has a "Fixed in" section or a GitHub/GitLab PR link, and "verify" appears anywhere
 *   in the title, description or mention.
 * Without either, the agent reproduces the bug as usual.
 */
export function isVerifyRequest(title: string, description: string, mention = "", hasFixSection = false): boolean {
  if (VERIFY_PHRASE.test(mention) || VERIFY_PHRASE.test(title)) return true;
  const all = `${title}\n${description}\n${mention}`;
  return VERIFY_WORD.test(all) && (hasFixSection || PR_LINK.test(all));
}

/**
 * "## Steps to reproduce", "**Expected:** foo", "Actual: bar", "## 🐛 Steps", or a label alone on
 * its line ("Steps", "Actual (as reported)") -> [section, rest of line]
 */
function matchHeader(line: string): [Section, string] | undefined {
  const cleaned = line
    .replace(/^\s*(#{1,6}\s+|>\s*|[-*+]\s+)?/, "")
    .replace(/[*_]/g, "")
    .replace(/^[^\p{L}\d]+/u, "") // emoji and other decoration before the label
    .trim()
    // "Actual (as reported):" -> "Actual:"
    .replace(/^([A-Za-z][A-Za-z ]{0,40}?)\s*\([^()]{0,40}\)\s*(?=:|$)/, "$1");
  const m = cleaned.match(/^([A-Za-z][A-Za-z ]{0,40}?)\s*(?::\s*(.*))?$/);
  if (!m) return undefined;
  const hit = SECTION_LABELS.find(([, re]) => re.test(m[1].trim()));
  return hit ? [hit[0], (m[2] ?? "").trim()] : undefined;
}

/** A heading or a bold-only line we don't know ("## Environment", "**Screenshots**"): ends the section. */
const OTHER_HEADING = /^\s*(#{1,6}\s+\S|(\*\*|__)[^*_]+(\*\*|__):?\s*$)/;

const FENCE = /^\s*(```|~~~)/;
const LIST_ITEM = /^\s*(\d+[.)]|[-*+])\s+/;
const CHECKBOX = /^\[[ xX]\]\s+/;

/** Hosts that are never the page to test: Linear itself and its file uploads. */
const SKIP_HOST = /(^|\.)linear\.app$/i;

/** Address ranges a cloud browser can't (or shouldn't) reach: loopback, private, link-local, CGNAT, "this network". */
const PRIVATE_RANGES = (() => {
  const list = new BlockList();
  for (const [net, bits] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16],
  ] as const) list.addSubnet(net, bits, "ipv4");
  list.addAddress("::", "ipv6");
  list.addAddress("::1", "ipv6");
  list.addSubnet("fc00::", 7, "ipv6");
  list.addSubnet("fe80::", 10, "ipv6");
  return list;
})();

/** True for an IP literal in a private range. IPv4-mapped IPv6 (::ffff:10.0.0.1) is checked as IPv4. */
function isPrivateIp(ip: string): boolean {
  const kind = isIP(ip);
  if (!kind) return false;
  return PRIVATE_RANGES.check(ip, kind === 4 ? "ipv4" : "ipv6");
}

/** Wildcard-DNS services that resolve a name with an IP in it to that IP (10.0.0.1.nip.io, 10-0-0-1.sslip.io). */
const IP_IN_NAME_DNS = /(^|\.)(nip\.io|sslip\.io|xip\.io|traefik\.me|localtest\.me|lvh\.me)$/;

/** The IPv4 address a nip.io-style name embeds, as dotted, dashed or 8-hex-digit labels. */
function embeddedIpv4(host: string): string | undefined {
  const m = host.match(/(?:^|[.-])(\d{1,3})[.-](\d{1,3})[.-](\d{1,3})[.-](\d{1,3})(?=[.-]|$)/);
  if (m) return m.slice(1, 5).map(Number).join(".");
  const hex = host.match(/(?:^|[.-])([0-9a-f]{8})(?=\.)/);
  if (hex) return [0, 2, 4, 6].map((i) => parseInt(hex[1].slice(i, i + 2), 16)).join(".");
  return undefined;
}

/**
 * localhost, loopback, RFC 1918, link-local, CGNAT, ULA, `.local`/`.internal`, and names that
 * resolve to those through wildcard DNS (localtest.me, 10.0.0.1.nip.io). TinyFish's browser runs in
 * TinyFish's cloud and can't open these anyway: this check is only there to say so up front. It
 * doesn't resolve DNS, so a public name that points at a private address still gets through.
 */
export function isPrivateUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  } catch {
    return false;
  }
  if (isIP(host)) return isPrivateIp(host);
  if (!host || host === "localhost" || /\.(localhost|local|internal|home\.arpa)$/.test(host)) return true;
  if (/(^|\.)(localtest\.me|lvh\.me)$/.test(host)) return true; // every name under these is 127.0.0.1
  if (IP_IN_NAME_DNS.test(host)) {
    const ip = embeddedIpv4(host);
    return ip !== undefined && isPrivateIp(ip);
  }
  return false;
}

/** Linear escapes underscores in Markdown ("foo\_bar"). */
const unescapeLinear = (s: string) => s.replace(/\\_/g, "_");

/** Trailing punctuation that isn't part of the URL, keeping balanced parentheses (Wikipedia). */
function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const before = url;
    url = url.replace(/[.,;:!?'"*_]+$/, "");
    if (url.endsWith(")") && (url.match(/\(/g) ?? []).length < (url.match(/\)/g) ?? []).length) url = url.slice(0, -1);
    if (url === before) return url;
  }
}

/**
 * Every http(s) URL in `text`, in order, without image links (`![..](..)`) and Linear's own links.
 * Handles `<https://..>`, `[text](https://..)`, trailing punctuation and "\_".
 */
export function extractUrls(text: string): string[] {
  const cleaned = unescapeLinear(text).replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  const urls: string[] = [];
  // A bracketed IPv6 host ("http://[::1]:3000/") is the only place a URL may hold brackets.
  for (const m of cleaned.matchAll(/https?:\/\/(?:\[[0-9a-f:.]+\])?[^\s<>"'`[\]]*/gi)) {
    const url = trimUrl(m[0]);
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {
      continue;
    }
    if (!SKIP_HOST.test(host)) urls.push(url);
  }
  return urls;
}

/** The first usable URL in `text`, or undefined. */
export const firstUrl = (text: string) => extractUrls(text)[0];

/** Linear sometimes keeps the code fence around a pasted body; unwrap it if it's the whole thing. */
function unwrapWholeFence(text: string): string {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length >= 2 && FENCE.test(lines[0]) && /^\s*(```|~~~)\s*$/.test(lines.at(-1)!) && !lines.slice(1, -1).some((l) => FENCE.test(l))) {
    return lines.slice(1, -1).join("\n");
  }
  return text;
}

export const MAX_DESCRIPTION_CHARS = 3000;

const clipText = (s: string, max: number) => (cpLength(s) > max ? `${codePoints(s, max).trimEnd()} [truncated]` : s);

/** Parses the issue description (Markdown) into the fields a repro needs. */
export function parseBugReport(title: string, description: string, extraText = ""): BugReport {
  const body = unwrapWholeFence(unescapeLinear(description));
  const sections: Partial<Record<Section, string[]>> = {};
  const outsideFences: string[] = [];
  /** outsideFences without the "Fixed in" section, so a PR link is never taken as the page to test. */
  const urlSearch: string[] = [];
  let current: Section | undefined;
  let inFence = false;
  for (const line of body.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    outsideFences.push(line);

    const header = matchHeader(line);
    if ((header?.[0] ?? current) !== "fix") urlSearch.push(line);
    if (header) {
      current = header[0];
      sections[current] ??= [];
      if (header[1]) sections[current]!.push(header[1]);
      continue;
    }
    if (OTHER_HEADING.test(line)) {
      current = undefined;
      continue;
    }
    if (!current) continue;
    const lines = sections[current]!;
    if (!line.trim()) {
      if (ONE_PARAGRAPH.includes(current) && lines.length) current = undefined;
      continue;
    }
    // An indented line that isn't a new list item continues the previous one (wrapped step).
    if (/^\s+\S/.test(line) && !LIST_ITEM.test(line) && lines.length) {
      lines[lines.length - 1] += " " + line.trim();
    } else {
      lines.push(line.trim());
    }
  }

  const join = (s?: string[]) => (s?.length ? s.join("\n").trim() : undefined);
  const steps = (sections.steps ?? [])
    .map((l) => l.replace(LIST_ITEM, "").replace(CHECKBOX, "").trim())
    .filter(Boolean);

  // "US, AU. Follow-up: DE." means test US and AU now; DE is for a later rerun.
  const countryText = (sections.countries ?? []).map((l) => l.replace(/\bfollow[- ]?ups?\b[\s\S]*$/i, "")).join("\n");
  const fromSection = findCountries(countryText, true);
  const fromNote = findCountries(extraText);
  // Countries asked for in the mention win over the issue's own list.
  const countries = fromNote.codes.length ? fromNote.codes : fromSection.codes;
  const skippedCountries = [...new Set([...fromSection.skipped, ...fromNote.skipped])];

  const verifyFix = isVerifyRequest(title, body, extraText, sections.fix !== undefined);
  // In verify mode a PR link ("Fixed in https://github.com/.../pull/42") is never the page to test.
  const pageUrl = (text: string) => (verifyFix ? extractUrls(text).find((u) => !PR_LINK.test(u)) : firstUrl(text));
  // Priority: the URL/Page label, the mention, the title, then the rest of the description.
  const url =
    firstUrl(join(sections.url) ?? "") ?? pageUrl(extraText) ?? pageUrl(title) ?? pageUrl((verifyFix ? urlSearch : outsideFences).join("\n"));
  const privateUrl = url && isPrivateUrl(url) ? url : undefined;

  const bug: BugReport = {
    title: title.trim(),
    url: privateUrl ? undefined : url,
    steps,
    expected: join(sections.expected),
    actual: join(sections.actual),
    countries,
  };
  if (skippedCountries.length) bug.skippedCountries = skippedCountries;
  if (body.trim()) bug.description = clipText(body.trim(), MAX_DESCRIPTION_CHARS);
  if (extraText.trim()) bug.note = clipText(extraText.trim(), 1500);
  if (privateUrl) bug.privateUrl = privateUrl;
  const fixedIn = join(sections.fix);
  if (fixedIn) bug.fixedIn = clipText(fixedIn, 500);
  if (verifyFix) bug.verifyFix = true;
  return bug;
}

const decodeEntities = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/**
 * Reads Linear's `promptContext` (the XML-ish string in AgentSessionEvent `created` webhooks).
 * Returns the issue title/description and the text of the comment that mentioned the agent:
 * the last comment in the primary thread with a user mention in it, not the whole thread.
 */
export function readPromptContext(promptContext: string): { title: string; description: string; comment: string } {
  const issueBlock = promptContext.match(/<issue\b[^>]*>([\s\S]*?)(<parent-issue\b|<\/issue>)/)?.[1] ?? promptContext;
  const tag = (src: string, name: string) =>
    decodeEntities(src.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`))?.[1] ?? "").trim();
  const thread = promptContext.match(/<primary-directive-thread\b[^>]*>([\s\S]*?)<\/primary-directive-thread>/)?.[1] ?? "";
  const comments = [...thread.matchAll(/<comment\b[^>]*>([\s\S]*?)<\/comment>/g)].map((m) => m[1]);
  const mention = comments.filter((c) => /<user\b/.test(c)).at(-1) ?? comments.at(-1) ?? "";
  const comment = decodeEntities(mention.replace(/<user\b[^>]*>[\s\S]*?<\/user>/g, "").trim());
  return { title: tag(issueBlock, "title"), description: tag(issueBlock, "description"), comment };
}

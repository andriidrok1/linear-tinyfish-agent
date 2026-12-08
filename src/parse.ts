/** Countries TinyFish's proxy_config.country_code accepts (OpenAPI enum for /v1/automation/run-sse). */
export const SUPPORTED_COUNTRIES = ["US", "GB", "CA", "DE", "FR", "JP", "AU"] as const;

const COUNTRY_NAMES: Record<string, string> = {
  "united states": "US", usa: "US", america: "US",
  "united kingdom": "GB", uk: "GB", britain: "GB", england: "GB",
  canada: "CA", germany: "DE", france: "FR", japan: "JP", australia: "AU",
};

export interface BugReport {
  title: string;
  url?: string;
  steps: string[];
  expected?: string;
  actual?: string;
  /** Countries named in the issue or the mention, in order. Empty means "use defaults". */
  countries: string[];
}

/**
 * Finds country codes in free text: upper-case ISO codes ("DE, US"), "UK", or English names.
 * Lower-case two-letter words are ignored so "us" in a sentence doesn't count.
 */
export function parseCountries(text: string): string[] {
  const found: { code: string; at: number }[] = [];
  for (const m of text.matchAll(/\b[A-Z]{2}\b/g)) {
    const code = m[0] === "UK" ? "GB" : m[0];
    if ((SUPPORTED_COUNTRIES as readonly string[]).includes(code)) found.push({ code, at: m.index! });
  }
  const lower = text.toLowerCase();
  for (const [name, code] of Object.entries(COUNTRY_NAMES)) {
    if (name === "uk") continue; // handled above as an upper-case code
    for (const m of lower.matchAll(new RegExp(`\\b${name}\\b`, "g"))) found.push({ code, at: m.index! });
  }
  found.sort((a, b) => a.at - b.at);
  return [...new Set(found.map((f) => f.code))];
}

type Section = "url" | "steps" | "expected" | "actual" | "countries";

const SECTION_LABELS: [Section, RegExp][] = [
  ["steps", /^(steps( to reproduce)?|repro( steps)?|reproduction( steps)?|how to reproduce|str)$/i],
  ["expected", /^expected( behaviou?r| result)?$/i],
  ["actual", /^(actual|observed|what happens)( behaviou?r| result)?$/i],
  ["url", /^(url|link|page|site|where)$/i],
  ["countries", /^(countries|country|regions?|locations?|test from|geo|(countries|regions) to test( from)?|test countries)$/i],
];

/** Sections that hold one short value. They end at the first blank line after it. */
const ONE_PARAGRAPH: Section[] = ["url", "countries"];

/**
 * "## Steps to reproduce", "**Expected:** foo", "Actual: bar", or a label alone on its line
 * ("Steps", "Actual (as reported)") -> [section, rest of line]
 */
function matchHeader(line: string): [Section, string] | undefined {
  const cleaned = line
    .replace(/^\s*(#{1,6}\s+|>\s*|[-*+]\s+)?/, "")
    .replace(/[*_]/g, "")
    .trim()
    // "Actual (as reported):" -> "Actual:"
    .replace(/^([A-Za-z][A-Za-z ]{0,40}?)\s*\([^()]{0,40}\)\s*(?=:|$)/, "$1");
  const m = cleaned.match(/^([A-Za-z][A-Za-z ]{0,40}?)\s*(?::\s*(.*))?$/);
  if (!m) return undefined;
  const hit = SECTION_LABELS.find(([, re]) => re.test(m[1].trim()));
  return hit ? [hit[0], (m[2] ?? "").trim()] : undefined;
}

const URL_RE = /https?:\/\/[^\s<>()[\]"'`]+/;

function firstUrl(text: string): string | undefined {
  return text.match(URL_RE)?.[0].replace(/[.,;:!?]+$/, "");
}

const LIST_ITEM = /^\s*(\d+[.)]|[-*+])\s+/;

/** Parses the issue description (Markdown) into the fields a repro needs. */
export function parseBugReport(title: string, description: string, extraText = ""): BugReport {
  const sections: Partial<Record<Section, string[]>> = {};
  let current: Section | undefined;
  for (const line of description.split(/\r?\n/)) {
    const header = matchHeader(line);
    if (header) {
      current = header[0];
      sections[current] ??= [];
      if (header[1]) sections[current]!.push(header[1]);
      continue;
    }
    if (!current || /^\s*(```|~~~)/.test(line)) continue;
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
    .map((l) => l.replace(LIST_ITEM, "").trim())
    .filter(Boolean);

  // "US, AU. Follow-up: DE." means test US and AU now; DE is for a later rerun.
  const countryText = (sections.countries ?? []).map((l) => l.replace(/\bfollow[- ]?ups?\b[\s\S]*$/i, "")).join("\n");
  const countries = parseCountries([countryText, extraText].join("\n"));

  return {
    title: title.trim(),
    url: firstUrl(join(sections.url) ?? "") ?? firstUrl(description) ?? firstUrl(extraText) ?? firstUrl(title),
    steps,
    expected: join(sections.expected),
    actual: join(sections.actual),
    countries,
  };
}

const decodeEntities = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/**
 * Reads Linear's `promptContext` (the XML-ish string in AgentSessionEvent `created` webhooks).
 * Returns the issue title/description and the text of the comment that mentioned the agent.
 */
export function readPromptContext(promptContext: string): { title: string; description: string; comment: string } {
  const issueBlock = promptContext.match(/<issue\b[^>]*>([\s\S]*?)(<parent-issue\b|<\/issue>)/)?.[1] ?? promptContext;
  const tag = (src: string, name: string) =>
    decodeEntities(src.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`))?.[1] ?? "").trim();
  const thread = promptContext.match(/<primary-directive-thread\b[^>]*>([\s\S]*?)<\/primary-directive-thread>/)?.[1] ?? "";
  const comment = decodeEntities(
    [...thread.matchAll(/<comment\b[^>]*>([\s\S]*?)<\/comment>/g)]
      .map((m) => m[1].replace(/<user\b[^>]*>[\s\S]*?<\/user>/g, "").trim())
      .join("\n"),
  );
  return { title: tag(issueBlock, "title"), description: tag(issueBlock, "description"), comment };
}

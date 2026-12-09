// Small text helpers shared by the report, the goal and the logs.

/**
 * The first `max` code points of `s`, so an emoji or other astral character is never cut in half.
 * `s.slice` counts UTF-16 units and can leave a lone surrogate behind.
 */
export function codePoints(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join("") : s;
}

/** Length in code points. */
export const cpLength = (s: string) => Array.from(s).length;

/**
 * Markdown images removed and Markdown links turned into their text, for text that comes from a
 * website through TinyFish: a page could otherwise put a tracking image or a disguised link into
 * the Linear thread.
 */
export function plainText(s: string): string {
  return s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1");
}

/**
 * What goes into a log line for an error: its message plus HTTP status and error code when it has
 * them. Never the whole object: Linear SDK errors carry the request variables and response body.
 */
export function describeError(err: unknown): string {
  if (err === undefined || err === null) return "";
  if (!(err instanceof Error) && typeof err !== "object") return String(err);
  const e = err as { message?: unknown; status?: unknown; code?: unknown; type?: unknown; raw?: { response?: { status?: unknown } } };
  const message = typeof e.message === "string" && e.message ? e.message : err instanceof Error ? err.name : "unknown error";
  const status = e.status ?? e.raw?.response?.status;
  const code = typeof e.code === "string" || typeof e.code === "number" ? e.code : typeof e.type === "string" ? e.type : undefined;
  const extra = [status !== undefined && status !== null ? `status ${String(status)}` : "", code !== undefined ? `code ${String(code)}` : ""].filter(Boolean);
  const text = codePoints(message, 500);
  return extra.length ? `${text} (${extra.join(", ")})` : text;
}

/** The default `log(msg, err)` of the server, agent and OAuth layer. */
export const logError = (msg: string, err?: unknown) => (err === undefined ? console.error(msg) : console.error(`${msg}: ${describeError(err)}`));

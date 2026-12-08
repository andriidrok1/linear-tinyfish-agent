import { describe, it, expect } from "vitest";
import { OUTPUT_SCHEMA } from "../src/repro";

// https://docs.tinyfish.ai/tinyagent/api/agent/structured-output.md: any other keyword is rejected with a 400.
const ALLOWED = new Set(["anyOf", "enum", "format", "items", "maxItems", "maximum", "minItems", "minimum", "nullable", "properties", "propertyOrdering", "required", "type"]);

function keywords(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== "object" || Array.isArray(node)) return out;
  for (const [k, v] of Object.entries(node)) {
    out.push(k);
    if (k === "properties") Object.values(v as object).forEach((p) => keywords(p, out));
    else if (k === "items") keywords(v, out);
  }
  return out;
}

describe("output_schema", () => {
  it("uses only keywords TinyFish accepts", () => {
    expect(keywords(OUTPUT_SCHEMA).filter((k) => !ALLOWED.has(k))).toEqual([]);
  });
});

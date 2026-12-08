import type { ActivityContent, AgentLinear, PlanStep } from "../src/linear.js";

/** An SSE response whose bytes arrive in awkward chunks, to exercise the parser. */
export function sseResponse(events: object[], chunkSize = 17): Response {
  const text = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

export type Call =
  | { kind: "activity"; content: ActivityContent; ephemeral: boolean }
  | { kind: "plan"; plan: PlanStep[] }
  | { kind: "url"; label: string; url: string }
  | { kind: "move"; issueId: string };

export class FakeLinear implements AgentLinear {
  calls: Call[] = [];
  issue?: { id: string; identifier: string; title: string; description: string };

  async activity(_s: string, content: ActivityContent, ephemeral = false) {
    this.calls.push({ kind: "activity", content, ephemeral });
  }
  async setPlan(_s: string, plan: PlanStep[]) {
    this.calls.push({ kind: "plan", plan });
  }
  async addExternalUrl(_s: string, label: string, url: string) {
    this.calls.push({ kind: "url", label, url });
  }
  async moveToFirstStartedState(issueId: string) {
    this.calls.push({ kind: "move", issueId });
  }
  async sessionIssue() {
    return this.issue;
  }

  activities(type?: string) {
    return this.calls
      .filter((c): c is Extract<Call, { kind: "activity" }> => c.kind === "activity")
      .map((c) => c.content)
      .filter((c) => !type || c.type === type);
  }
}

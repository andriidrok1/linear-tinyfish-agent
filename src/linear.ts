import { LinearClient } from "@linear/sdk";

export type ActivityContent =
  | { type: "thought" | "response" | "error" | "elicitation"; body: string }
  | { type: "action"; action: string; parameter: string; result?: string };

export interface PlanStep {
  content: string;
  status: "pending" | "inProgress" | "completed" | "canceled";
}

/** The handful of Linear calls the agent makes. Kept as an interface so tests can record them. */
export interface AgentLinear {
  activity(agentSessionId: string, content: ActivityContent, ephemeral?: boolean): Promise<void>;
  setPlan(agentSessionId: string, plan: PlanStep[]): Promise<void>;
  addExternalUrl(agentSessionId: string, label: string, url: string): Promise<void>;
  moveToFirstStartedState(issueId: string): Promise<void>;
  sessionIssue(agentSessionId: string): Promise<{ id: string; identifier: string; title: string; description: string } | undefined>;
}

/**
 * Asks for the token on every call (the OAuth layer caches and refreshes it), so a long run
 * doesn't keep using a token that expired halfway through.
 */
export class SdkAgentLinear implements AgentLinear {
  private cached?: { token: string; client: LinearClient };

  constructor(private getToken: () => Promise<string>) {}

  private async sdk(): Promise<LinearClient> {
    const token = await this.getToken();
    if (this.cached?.token !== token) {
      this.cached = { token, client: new LinearClient({ accessToken: token }) };
    }
    return this.cached.client;
  }

  async activity(agentSessionId: string, content: ActivityContent, ephemeral = false) {
    await (await this.sdk()).createAgentActivity({ agentSessionId, content, ephemeral });
  }

  async setPlan(agentSessionId: string, plan: PlanStep[]) {
    // The SDK types `plan` as JSONObject; the API takes the array as is.
    await (await this.sdk()).updateAgentSession(agentSessionId, { plan: plan as any });
  }

  async addExternalUrl(agentSessionId: string, label: string, url: string) {
    await (await this.sdk()).updateAgentSession(agentSessionId, { addedExternalUrls: [{ label, url }] });
  }

  /**
   * Per https://linear.app/developers/agent-best-practices: if the issue isn't already
   * started/completed/canceled, move it to the team's `started` state with the lowest position.
   */
  async moveToFirstStartedState(issueId: string) {
    const client = await this.sdk();
    const { data } = await client.client.rawRequest<any, { id: string }>(
      `query($id: String!) {
        issue(id: $id) {
          state { type }
          team { states(filter: { type: { eq: "started" } }) { nodes { id position } } }
        }
      }`,
      { id: issueId },
    );
    const issue = data?.issue;
    if (!issue || ["started", "completed", "canceled"].includes(issue.state?.type)) return;
    const states: { id: string; position: number }[] = issue.team?.states?.nodes ?? [];
    const first = states.sort((a, b) => a.position - b.position)[0];
    if (first) await client.updateIssue(issueId, { stateId: first.id });
  }

  async sessionIssue(agentSessionId: string) {
    const { data } = await (await this.sdk()).client.rawRequest<any, { id: string }>(
      `query($id: String!) { agentSession(id: $id) { issue { id identifier title description } } }`,
      { id: agentSessionId },
    );
    const issue = data?.agentSession?.issue;
    return issue ? { ...issue, description: issue.description ?? "" } : undefined;
  }
}

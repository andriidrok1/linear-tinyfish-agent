import { LinearClient } from "@linear/sdk";

export type ActivityContent =
  | { type: "thought" | "response" | "error" | "elicitation"; body: string }
  | { type: "action"; action: string; parameter: string; result?: string };

export interface ExternalUrl {
  label: string;
  url: string;
}

export interface PlanStep {
  content: string;
  status: "pending" | "inProgress" | "completed" | "canceled";
}

/** The handful of Linear calls the agent makes. Kept as an interface so tests can record them. */
export interface AgentLinear {
  activity(agentSessionId: string, content: ActivityContent, ephemeral?: boolean): Promise<void>;
  setPlan(agentSessionId: string, plan: PlanStep[]): Promise<void>;
  /** Replaces the session's external links (not appends), so reruns don't pile up stale ones. */
  setExternalUrls(agentSessionId: string, urls: ExternalUrl[]): Promise<void>;
  moveToFirstStartedState(issueId: string): Promise<void>;
  sessionIssue(agentSessionId: string): Promise<{ id: string; identifier: string; title: string; description: string } | undefined>;
}

/** Linear's "token is no good" answer: HTTP 401 or an AuthenticationError GraphQL error. */
export function isAuthError(err: unknown): boolean {
  const e = err as { type?: string; status?: number; raw?: { response?: { status?: number } } } | undefined;
  return e?.type === "AuthenticationError" || e?.status === 401 || e?.raw?.response?.status === 401;
}

/**
 * Asks for the token on every call (the OAuth layer caches and refreshes it), so a long run
 * doesn't keep using a token that expired halfway through. A call Linear rejects with 401
 * (token revoked or rotated early) gets one forced refresh and one retry.
 */
export class SdkAgentLinear implements AgentLinear {
  private cached?: { token: string; client: LinearClient };

  constructor(
    private getToken: () => Promise<string>,
    /** Gets a fresh token even if the stored one looks valid. Receives the token Linear rejected. */
    private forceRefresh?: (rejected: string) => Promise<string>,
    private makeClient: (token: string) => LinearClient = (token) => new LinearClient({ accessToken: token }),
  ) {}

  private client(token: string): LinearClient {
    if (this.cached?.token !== token) this.cached = { token, client: this.makeClient(token) };
    return this.cached.client;
  }

  private async call<T>(fn: (client: LinearClient) => Promise<T>): Promise<T> {
    const token = await this.getToken();
    try {
      return await fn(this.client(token));
    } catch (err) {
      if (!this.forceRefresh || !isAuthError(err)) throw err;
      return fn(this.client(await this.forceRefresh(token)));
    }
  }

  async activity(agentSessionId: string, content: ActivityContent, ephemeral = false) {
    await this.call((c) => c.createAgentActivity({ agentSessionId, content, ephemeral }));
  }

  async setPlan(agentSessionId: string, plan: PlanStep[]) {
    // The SDK types `plan` as JSONObject; the API takes the array as is.
    await this.call((c) => c.updateAgentSession(agentSessionId, { plan: plan as any }));
  }

  async setExternalUrls(agentSessionId: string, urls: ExternalUrl[]) {
    await this.call((c) => c.updateAgentSession(agentSessionId, { externalUrls: urls }));
  }

  /**
   * Per https://linear.app/developers/agent-best-practices: if the issue isn't already
   * started/completed/canceled, move it to the team's `started` state with the lowest position.
   */
  moveToFirstStartedState(issueId: string) {
    return this.call((client) => this.moveIssue(client, issueId));
  }

  private async moveIssue(client: LinearClient, issueId: string) {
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
    const { data } = await this.call((c) =>
      c.client.rawRequest<any, { id: string }>(`query($id: String!) { agentSession(id: $id) { issue { id identifier title description } } }`, {
        id: agentSessionId,
      }),
    );
    const issue = data?.agentSession?.issue;
    return issue ? { ...issue, description: issue.description ?? "" } : undefined;
  }
}

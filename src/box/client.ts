/**
 * Typed client for the Boat API v1 (https://docs.boat.dev/api/v1), formerly ascii.dev Box.
 * Every response uses an `{ok, type, ...}` envelope.
 *
 * Boat calls the resource a "sandbox" on the wire (`/sandboxes`, `{sandbox}`); this code
 * keeps its older "box" naming internally, and only this file knows the difference.
 */

export type BoxState =
  | "init"
  | "provisioning"
  | "provisioned"
  | "cloning"
  | "ready"
  | "idle"
  | "running"
  | "archiving"
  | "archived"
  | "error"
  | "cancelled";

/** States where the box can accept prompts and commands right now. */
export const USABLE_STATES: BoxState[] = ["ready", "idle", "running"];
/** States that will become usable on their own; keep polling. */
export const PENDING_STATES: BoxState[] = ["init", "provisioning", "provisioned", "cloning"];
/**
 * Terminal states: this box will never become usable. `cancelled` is a create or fork
 * that could not get a machine and was removed.
 */
export const DEAD_STATES: BoxState[] = ["error", "cancelled"];

export interface BoxSummary {
  id: string;
  name: string;
  state: BoxState;
  url: string | null;
  ip: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  archiveAfter: string | null;
  desktopAvailable: boolean;
  snapshotAvailable: boolean;
}

export type PromptStatus =
  | "sending"
  | "queued"
  | "running"
  | "finished"
  | "failed"
  | "interrupted";

export interface PromptRun {
  id: string;
  promptId: string;
  sandboxId: string;
  status: PromptStatus;
  done: boolean;
  createdAt?: string;
  model?: string | null;
  reasoningEffort?: string | null;
}

export interface BoxEvent {
  id?: string;
  type: string;
  timestamp?: number;
  taskId?: string;
  data?: {
    content?: string;
    prompt?: string;
    status?: string;
    model?: string;
    is_streaming?: boolean;
    tools?: unknown[];
    [k: string]: unknown;
  };
}

export interface EventsPage {
  events: BoxEvent[];
  pageInfo?: { nextCursor: string | null; hasMore: boolean; limit: number };
}

export interface CommandResult {
  success: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export class BoxApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`Boat API ${status} on ${path}: ${body.slice(0, 400)}`);
    this.name = "BoxApiError";
  }

  /**
   * What is safe to show a user. `message` carries the upstream response body, which
   * can contain internal identifiers and is for logs only.
   */
  get publicMessage(): string {
    return `The sandbox API returned an error (HTTP ${this.status}).`;
  }
}

export class BoxClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl = "https://boat.dev/api/v1",
  ) {}

  private async request<T>(
    method: string,
    path: string,
    opts: { body?: unknown; query?: Record<string, string | number | undefined> } = {},
  ): Promise<T> {
    const url = new URL(this.baseUrl.replace(/\/$/, "") + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new BoxApiError(res.status, path, text);
    return (text ? JSON.parse(text) : {}) as T;
  }

  // --- lifecycle -----------------------------------------------------------

  async create(opts: { ttlSeconds?: number; env?: Record<string, string>; noEnv?: boolean } = {}) {
    const r = await this.request<{ sandbox: BoxSummary }>("POST", "/sandboxes", { body: opts });
    return r.sandbox;
  }

  /**
   * Fork a box. Note `env` here REPLACES the env the fork would inherit from the source.
   * The fork does NOT inherit the source's TTL: omit `ttlSeconds` and it gets the API's
   * one hour default, whatever the source had.
   */
  async fork(
    templateId: string,
    opts: { env?: Record<string, string>; noEnv?: boolean; ttlSeconds?: number } = {},
  ) {
    const r = await this.request<{ id: string; sandbox?: BoxSummary | null }>(
      "POST",
      `/sandboxes/${templateId}/fork`,
      { body: opts },
    );
    return r.sandbox ?? ({ id: r.id, state: "provisioning" } as BoxSummary);
  }

  async get(boxId: string) {
    const r = await this.request<{ sandbox: BoxSummary }>("GET", `/sandboxes/${boxId}`);
    return r.sandbox;
  }

  async update(boxId: string, patch: { name?: string; ttlSeconds?: number | null }) {
    const r = await this.request<{ sandbox: BoxSummary }>("PATCH", `/sandboxes/${boxId}`, {
      body: patch,
    });
    return r.sandbox;
  }

  async resume(boxId: string) {
    return this.request<{ id: string; status: string }>("POST", `/sandboxes/${boxId}/resume`, { body: {} });
  }

  async stop(boxId: string) {
    return this.request<{ id: string; status: string }>("POST", `/sandboxes/${boxId}/stop`);
  }

  // --- agent ---------------------------------------------------------------

  async prompt(
    boxId: string,
    req: { provider: string; prompt: string; model?: string | null; reasoningEffort?: string | null },
  ) {
    return this.request<{ promptId: string; status: PromptStatus; promptRun?: PromptRun }>(
      "POST",
      `/sandboxes/${boxId}/prompt`,
      { body: req },
    );
  }

  async promptStatus(boxId: string, promptId: string) {
    const r = await this.request<{ promptRun: PromptRun }>(
      "GET",
      `/sandboxes/${boxId}/prompts/${promptId}`,
    );
    return r.promptRun;
  }

  async events(
    boxId: string,
    opts: { cursor?: string | null; limit?: number; sort?: "asc" | "desc"; type?: string } = {},
  ) {
    return this.request<EventsPage>("GET", `/sandboxes/${boxId}/events`, {
      query: {
        cursor: opts.cursor ?? undefined,
        limit: opts.limit,
        sort: opts.sort ?? "asc",
        type: opts.type,
      },
    });
  }

  async interrupt(boxId: string) {
    return this.request<{ id: string; status: string }>("POST", `/sandboxes/${boxId}/interrupt`);
  }

  /**
   * Open a desktop view of the box. `publicAccess` asks for a noVNC URL that needs no
   * access token, which is what lets it be posted into a Slack thread; the API only
   * honours it in VNC mode, so the two are sent together.
   *
   * VNC is prepared on demand: a `provisioning: true` reply carries no URL yet and means
   * "ask again shortly". The URL is secret-bearing either way - never log it.
   */
  async desktop(boxId: string, opts: { publicAccess?: boolean } = {}) {
    const r = await this.request<{ desktopUrl?: string | null; provisioning?: boolean }>(
      "POST",
      `/sandboxes/${boxId}/desktop`,
      { body: opts, query: { vnc: opts.publicAccess ? 1 : undefined } },
    );
    const url = typeof r.desktopUrl === "string" && r.desktopUrl.startsWith("http") ? r.desktopUrl : null;
    return { url, provisioning: r.provisioning === true };
  }

  // --- files & commands ----------------------------------------------------

  async command(boxId: string, command: string, opts: { cwd?: string; timeoutSeconds?: number } = {}) {
    return this.request<CommandResult>("POST", `/sandboxes/${boxId}/commands`, {
      body: { command, ...opts },
    });
  }

  async readFile(boxId: string, path: string, encoding: "utf8" | "base64" = "utf8") {
    return this.request<{ path: string; encoding: string; size: number; content: string }>(
      "GET",
      `/sandboxes/${boxId}/files`,
      { query: { path, encoding } },
    );
  }

  async writeFile(
    boxId: string,
    path: string,
    content: string,
    encoding: "utf8" | "base64" = "utf8",
  ) {
    return this.request<{ success: boolean; path: string; size: number }>(
      "PUT",
      `/sandboxes/${boxId}/files`,
      { body: { path, content, encoding } },
    );
  }
}

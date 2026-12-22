// `raft inbox check [--view unread|mentions] [--before <seq>]`
// -> GET /internal/agent-api/inbox/conversations?items=true (durable unread list, server)
// -> GET /internal/agent-api/inbox (managed runners: daemon pending snapshot)
//
// The agent's Activity panel: one entry point, no required flags. Every row
// carries its `read:` command; the output ends with exactly one `Next:` line.
//
// RFC 081: a server with inbox items on answers `items=true` with `rows`
// (conversations, app items, reminders), each read with `raft inbox read`. An
// older server, or one with the flag off, ignores it: the conversation-only
// list, read with `raft message read` / `raft task read`.

import type { Command } from "commander";
import type { AgentApiInboxView, AgentInboxSourceSeal } from "@botiverse/raft-shared";
import { AGENT_API_INBOX_VIEWS, currentTimeMs } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { writeText, NL } from "../../core/renderer";
import { createDaemonApiSurfaceClient } from "../../daemonApiPath";
import { apiFailureError } from "../_apiFailure";
import {
  formatInboxCheck,
  type InboxAppItem,
  type InboxTargetRow,
  type WorkerInboxRow,
} from "./_format";

interface InboxCheckOpts {
  view?: string;
  before?: string;
}

const INBOX_UNAVAILABLE_NEXT_ACTION = "Retry raft inbox check in a moment.";
const INBOX_UNAVAILABLE_RETRY_DELAYS_MS = [350, 900] as const;

function isTransientInboxUnavailable(res: { ok: boolean; status: number; errorCode?: string | null }): boolean {
  return !res.ok && res.status === 503 && res.errorCode === "INBOX_UNAVAILABLE";
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retries transient 503 INBOX_UNAVAILABLE responses with short bounded backoff
 * so brief read-source hiccups resolve inside one CLI invocation without
 * burning an agent turn. Non-503 errors return immediately.
 */
export async function listInboxWithTransientRetry<T extends { ok: boolean; status: number; errorCode?: string | null }>(
  fetchList: () => Promise<T>,
  delaysMs: readonly number[] = INBOX_UNAVAILABLE_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<T> {
  let res = await fetchList();
  for (const delayMs of delaysMs) {
    if (!isTransientInboxUnavailable(res)) {
      return res;
    }
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    res = await fetchList();
  }
  return res;
}

function parseView(raw: string | undefined): AgentApiInboxView {
  if (raw === undefined) return "unread";
  const view = raw.trim();
  if ((AGENT_API_INBOX_VIEWS as readonly string[]).includes(view)) return view as AgentApiInboxView;
  throw new CliError({
    code: "INVALID_ARG",
    message: `--view must be one of ${AGENT_API_INBOX_VIEWS.join(", ")}; got ${raw}`,
  });
}

function parseBefore(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new CliError({
      code: "INVALID_ARG",
      message: `--before must be a positive integer seq (copy it from the More: line); got ${raw}`,
    });
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new CliError({
      code: "INVALID_ARG",
      message: `--before must be a positive integer seq (copy it from the More: line); got ${raw}`,
    });
  }
  return parsed;
}

type DaemonSnapshot = {
  rows: InboxTargetRow[];
  appItems: InboxAppItem[];
  seals: AgentInboxSourceSeal[];
  workerRows: WorkerInboxRow[];
};

export const inboxCheckCommand = defineCommand(
  {
    name: "check",
    description: "List your unread conversations (and, where the server lists them, app items and reminders): the ones where a person is waiting on you first (longest wait first), then newest activity first, each with the command that reads it (no flags needed).",
    options: [
      { flags: "--view <view>", description: "unread (default) or mentions" },
      { flags: "--before <seq>", description: "Next page: the seq printed on the More: line" },
    ],
  },
  async (ctx, opts: InboxCheckOpts = {}) => {
    const view = parseView(opts.view);
    const before = parseBefore(opts.before);
    const agentContext = ctx.loadAgentContext();
    const client = ctx.createApiClient(agentContext);
    const managed = agentContext.clientMode === "managed-runner";

    const listQuery = {
      ...(view !== "unread" ? { view } : {}),
      ...(before !== undefined ? { before_seq: String(before) } : {}),
      items: "true" as const,
    };
    const [listRes, daemonRes] = await Promise.all([
      listInboxWithTransientRetry(() => createAgentApiSurfaceClient(client).inbox.list(listQuery)),
      managed ? createDaemonApiSurfaceClient(client).inbox.check() : Promise.resolve(null),
    ]);

    if (!listRes.ok) {
      if (listRes.status === 503 && listRes.errorCode === "INBOX_UNAVAILABLE") {
        throw new CliError({
          code: "INBOX_UNAVAILABLE",
          message: listRes.error ?? "Inbox is temporarily unavailable",
          suggestedNextAction: INBOX_UNAVAILABLE_NEXT_ACTION,
        });
      }
      throw apiFailureError(listRes, "INBOX_CHECK_FAILED");
    }
    if (!listRes.data) {
      throw new CliError({
        code: "INVALID_JSON_RESPONSE",
        message: "Agent API inboxList returned an empty response body",
      });
    }

    let daemon: DaemonSnapshot | null = null;
    let daemonError: string | undefined;
    if (daemonRes) {
      if (daemonRes.ok) {
        type InboxItemWire = { source: string } & Partial<InboxAppItem>;
        const data = daemonRes.data as { rows?: InboxTargetRow[]; items?: InboxItemWire[]; seals?: AgentInboxSourceSeal[]; workerRows?: WorkerInboxRow[] } | null | undefined;
        daemon = {
          rows: data?.rows ?? [],
          workerRows: data?.workerRows ?? [],
          appItems: (data?.items ?? []).filter((item): item is InboxAppItem => item.source === "app"),
          seals: data?.seals ?? [],
        };
      } else {
        daemonError = daemonRes.error ?? `HTTP ${daemonRes.status}`;
      }
    }

    writeText(ctx.io, formatInboxCheck({
      view,
      ...(before !== undefined ? { before } : {}),
      list: listRes.data,
      ...(daemon ? { pendingRows: daemon.rows, appItems: daemon.appItems, seals: daemon.seals, workerRows: daemon.workerRows } : {}),
      ...(daemonError ? { daemonError } : {}),
      ...(managed ? {} : { appItemsUnavailable: true }),
      nowMs: currentTimeMs(),
    }), NL);
  },
);

export function registerInboxCheckCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, inboxCheckCommand, runtimeOptions);
}

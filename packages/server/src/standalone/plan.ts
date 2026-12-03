import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { ServerPlan } from "@botiverse/raft-shared";
import { isStandaloneMode } from "../config/deploymentMode";
import { getDb, type DatabaseExecutor } from "../db/index";
import { featureFlags, servers } from "../db/schema";
import {
  AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY,
  SILENT_TURN_END_FEATURE_FLAG_KEY,
  TURN_END_COMPACTION_FEATURE_FLAG_KEY,
  WAKE_RECYCLE_OAR_FEATURE_FLAG_KEY,
  WAKE_RECYCLE_TIER_GATE_FEATURE_FLAG_KEY,
  WAKE_RECYCLE_WARM_FEATURE_FLAG_KEY,
} from "../services/featureFlagService";

/** Standalone deployments disable Stripe billing and grant full local workspace features. */
export const STANDALONE_SERVER_PLAN: ServerPlan = "founder";

/** Opt-out env var to skip seeding standalone runtime-optimization feature flags. */
export const STANDALONE_DEFAULT_FLAGS_ENV = "RAFT_STANDALONE_DEFAULT_FLAGS";

/**
 * Server-scoped runtime optimization flags enabled by default in standalone mode
 * when no row exists yet. Uses `onConflictDoNothing` so operator edits or kill
 * switches are preserved across restarts.
 */
export const STANDALONE_DEFAULT_FEATURE_FLAGS: readonly {
  key: string;
  description: string;
}[] = [
  {
    key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY,
    description: "Standalone default: RFC 081 inline inbox items for reminders and app events",
  },
  {
    key: WAKE_RECYCLE_WARM_FEATURE_FLAG_KEY,
    description: "Standalone default: warm wake recycle for bloated agent sessions",
  },
  {
    key: WAKE_RECYCLE_TIER_GATE_FEATURE_FLAG_KEY,
    description: "Standalone default: cache-tier-aware cold-idle wake recycle",
  },
  {
    key: WAKE_RECYCLE_OAR_FEATURE_FLAG_KEY,
    description: "Standalone default: wake recycle on OAR runtimes",
  },
  {
    key: TURN_END_COMPACTION_FEATURE_FLAG_KEY,
    description: "Standalone default: native compaction at clean turn end past threshold",
  },
  {
    key: SILENT_TURN_END_FEATURE_FLAG_KEY,
    description: "Standalone default: end silent hung turns after idle timeout",
  },
];

export function resolveEffectiveStandalonePlan(
  plan: ServerPlan,
  env: NodeJS.ProcessEnv = process.env,
): ServerPlan {
  return isStandaloneMode(env) && plan === "free" ? STANDALONE_SERVER_PLAN : plan;
}

/**
 * Upgrade active standalone workspaces still stored on `free` to `founder` so
 * both service checks and direct SQL read sources (unread/inbox eligibility)
 * grant unlimited message history, uploads and Pro features.
 */
export async function ensureStandaloneServerPlans(
  executor: DatabaseExecutor = getDb(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (!isStandaloneMode(env)) return 0;
  const upgraded = await executor
    .update(servers)
    .set({
      plan: STANDALONE_SERVER_PLAN,
      planDowngradedAt: null,
    })
    .where(and(eq(servers.plan, "free"), isNull(servers.deletedAt)))
    .returning({ id: servers.id });
  return upgraded.length;
}

/**
 * Seed standalone-safe runtime optimization feature flags when absent so local
 * agents get RFC 081 inline inbox items and bounded session lifecycle controls
 * without clobbering existing operator overrides.
 */
export async function ensureStandaloneFeatureFlags(
  executor: DatabaseExecutor = getDb(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  if (!isStandaloneMode(env)) return [];
  const rawToggle = env[STANDALONE_DEFAULT_FLAGS_ENV]?.trim();
  if (rawToggle && /^(0|false|off)$/iu.test(rawToggle)) return [];
  const inserted = await executor
    .insert(featureFlags)
    .values(
      STANDALONE_DEFAULT_FEATURE_FLAGS.map((flag) => ({
        key: flag.key,
        description: flag.description,
        enabled: true,
        killSwitch: false,
        randomizationUnit: "server" as const,
        defaultEnabled: true,
        defaultVariant: null,
        salt: randomUUID(),
      })),
    )
    .onConflictDoNothing({ target: featureFlags.key })
    .returning({ key: featureFlags.key });
  return inserted.map((row) => row.key);
}

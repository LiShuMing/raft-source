import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { parse as parseJsonc } from "jsonc-parser";

interface StoredModelEntry {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  inputLimits?: Record<string, unknown>;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  promptCache?: Record<string, unknown>;
  contextWindow?: number;
  maxTokens?: number;
  compat?: Record<string, unknown>;
  thinkingLevelMap?: Record<string, unknown>;
  samplingParams?: Record<string, unknown>;
  samplingParamsByThinkingLevel?: Record<string, unknown>;
  type?: string;
}

interface HydratableModelRuntime {
  getModels(providerId?: string): readonly unknown[];
  registerProvider(providerId: string, config: Record<string, unknown>): void;
  refresh(options?: { allowNetwork?: boolean; providers?: string[] }): Promise<unknown>;
}

/**
 * Hydrate cached provider catalogs from `<agentDir>/models-store.json` when the
 * host Pi CLI is newer than Raft's bundled SDK and defines built-in providers
 * unknown to the bundled catalog. Existing populated providers are left intact,
 * and `models.json` overrides (`baseUrl`, `api`, `compat`) take precedence.
 */
export async function hydratePiHostStoredModels(
  modelRuntime: HydratableModelRuntime,
  agentDir: string,
): Promise<string[]> {
  let storedProviders: Record<string, { models?: unknown }>;
  try {
    const parsed = JSON.parse(readFileSync(path.join(agentDir, "models-store.json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    storedProviders = parsed as Record<string, { models?: unknown }>;
  } catch {
    return [];
  }

  let configuredProviders: Record<string, { baseUrl?: string; api?: string; compat?: Record<string, unknown> }> = {};
  try {
    const parsed = parseJsonc(readFileSync(path.join(agentDir, "models.json"), "utf8"));
    if (parsed?.providers && typeof parsed.providers === "object" && !Array.isArray(parsed.providers)) {
      configuredProviders = parsed.providers;
    }
  } catch {
    // Missing or invalid models.json is already surfaced by ModelRuntime itself.
  }

  const hydrated: string[] = [];
  for (const [providerId, entry] of Object.entries(storedProviders)) {
    if (!providerId.trim()) continue;
    if (modelRuntime.getModels(providerId).length > 0) continue;
    if (!entry || !Array.isArray(entry.models) || entry.models.length === 0) continue;

    const override = configuredProviders[providerId];
    const models = entry.models
      .filter((item): item is StoredModelEntry => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return false;
        const candidate = item as StoredModelEntry;
        if (typeof candidate.id !== "string" || !candidate.id.trim()) return false;
        if (candidate.type && candidate.type !== "chat") return false;
        const api = candidate.api ?? override?.api;
        const baseUrl = override?.baseUrl ?? candidate.baseUrl;
        return typeof api === "string" && api.length > 0 && typeof baseUrl === "string" && baseUrl.length > 0;
      })
      .map((candidate) => {
        const { provider: _provider, ...rest } = candidate as StoredModelEntry & { provider?: string };
        return {
          ...rest,
          api: candidate.api ?? override?.api,
          baseUrl: override?.baseUrl ?? candidate.baseUrl,
          ...(candidate.compat || override?.compat
            ? { compat: { ...candidate.compat, ...override?.compat } }
            : {}),
        };
      });

    if (models.length === 0) continue;
    try {
      modelRuntime.registerProvider(providerId, {
        ...(override?.baseUrl ? { baseUrl: override.baseUrl } : {}),
        models,
      });
      hydrated.push(providerId);
    } catch {
      // Skip malformed cached entries rather than breaking other providers.
    }
  }

  if (hydrated.length > 0) {
    await modelRuntime.refresh({ allowNetwork: false, providers: hydrated });
  }
  return hydrated;
}

export function readPiHostEnv(env: NodeJS.ProcessEnv, home = os.homedir()): Record<string, string> {
  const file = env.PI_ENV_FILE || path.join(home, ".env");
  try {
    return Object.fromEntries(Object.entries(parseEnv(readFileSync(file, "utf8")))
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && env[entry[0]] === undefined));
  } catch (error) {
    if (!env.PI_ENV_FILE && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("Cannot read the Pi host environment file.");
  }
}

export function resolvePiAgentDir(env: NodeJS.ProcessEnv, fallback: string): string {
  const directory = env.PI_CODING_AGENT_DIR || fallback;
  return directory === "~" ? os.homedir()
    : directory.startsWith("~/") ? path.join(os.homedir(), directory.slice(2))
    : path.resolve(directory);
}

export function piHostDefaultModel(
  model: string | null | undefined,
  env: NodeJS.ProcessEnv,
  defaults: { getDefaultProvider(): string | undefined; getDefaultModel(): string | undefined },
  models: readonly { provider: string; id: string }[],
  modelsPath?: string,
): string | null | undefined {
  if (model && model !== "default") return model;
  if (defaults.getDefaultProvider() || defaults.getDefaultModel() || !env.LLM_MODEL) return model;
  let configuredProviders: string[] = [];
  if (modelsPath) {
    try {
      const providers = parseJsonc(readFileSync(modelsPath, "utf8"))?.providers;
      configuredProviders = Object.entries(providers ?? {}).filter(([, provider]) => {
        const entries = (provider as { models?: { id: string }[] })?.models;
        return Array.isArray(entries) && entries.some((entry) => entry.id === env.LLM_MODEL);
      }).map(([provider]) => provider);
    } catch { /* The SDK reports invalid model configuration. */ }
  }
  const configured = models.filter((candidate) => candidate.id === env.LLM_MODEL && configuredProviders.includes(candidate.provider));
  const matches = configured.length ? configured : models.filter((candidate) => candidate.id === env.LLM_MODEL);
  return matches.length === 1 ? `${matches[0].provider}/${matches[0].id}` : model;
}

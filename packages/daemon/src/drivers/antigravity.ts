import { ambientProcessEnv } from "../processEnvPatch";
import { spawn } from "node:child_process";
import { spawnRuntimeChild } from "./runtimeChild";
import path from "node:path";
import {
  ANTIGRAVITY_MODEL_DETECTION_TIMEOUT_MS,
  clearClockTimeout,
  hydrateRuntimeConfig,
  runtimeConfigToLaunchFields,
  runtimeModelSourceOutcomeFromSet,
  setClockTimeout,
  type AgentConfig,
  type AxSurfaceText,
  type RuntimeModelInfo,
  type RuntimeModelSet,
  type RuntimeModelSourceOutcome,
} from "@botiverse/raft-shared";
import { buildCliTransportSystemPrompt, prepareCliTransport } from "./cliTransport";
import { AntigravityEventNormalizer } from "./antigravityEventNormalizer";
import {
  formatCommandLookupTiming,
  lookupCommandOnPath,
  lookupCommandOnPathAsync,
  readCommandVersion,
  withWindowsUserEnvironment,
  type CommandLookup,
  type ProbeDeps,
} from "./probe";
import { ProbeChildError } from "./probeChild";
import { resolveRuntimeLaunch, resolveWindowsDirectLaunch, type DirectLaunch, type WindowsLaunchDeps } from "./windowsLaunch";
import type { ParsedEvent, RuntimeDriver, RuntimeProbeResult, SpawnContext, SpawnResult } from "./types";
import {
  installManagedMcpRuntimeJsonOverlay,
  prepareManagedMcpRuntimeProxy,
} from "../managedMcpRuntimeProxy";

/** Escape hatch: absolute path or PATH name for `agy`. Checked before PATH discovery. */
export const ANTIGRAVITY_BIN_ENV = "ANTIGRAVITY_BIN";

export const ANTIGRAVITY_SUPPORTED_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const ANTIGRAVITY_EFFORT_SET = new Set<string>(ANTIGRAVITY_SUPPORTED_EFFORTS);
const ANTIGRAVITY_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const ANTIGRAVITY_LABEL_EFFORT_SUFFIX_RE = /^(.+?)\s*\((low|medium|high|xhigh|max)\)$/i;
// Orchestrator models in `agy` reject `--effort` at CLI validation time.
const ANTIGRAVITY_NO_EFFORT_MODEL_RE = /^gemini-pro-orchestrator(?:$|-)/i;

export const ANTIGRAVITY_ENV_OVERRIDES = {
  // `agy` switches to a separate file-based token store when it detects an SSH
  // session. Daemon agents commonly run under SSH-managed hosts, while the
  // human login lives in the normal local Antigravity credential store.
  SSH_CLIENT: undefined,
  SSH_CONNECTION: undefined,
  SSH_TTY: undefined,
  // Strip nested Antigravity CLI session variables when the daemon itself was
  // launched from inside an `agy` session (analogous to CLAUDECODE for Claude).
  ANTIGRAVITY_AGENT: undefined,
  ANTIGRAVITY_CONVERSATION_ID: undefined,
  ANTIGRAVITY_TRAJECTORY_ID: undefined,
  ANTIGRAVITY_SOURCE_METADATA: undefined,
  ANTIGRAVITY_CSRF_TOKEN: undefined,
  ANTIGRAVITY_LS_ADDRESS: undefined,
  ANTIGRAVITY_LS_VERSION: undefined,
} as const;

/** Cap on `agy models` stdout: a model listing is a few KB. */
export const ANTIGRAVITY_MODEL_PROBE_MAX_OUTPUT_BYTES = 1024 * 1024;

interface AntigravityModelsCommandResult {
  status: number | null;
  stdout?: string | Buffer | null;
  error?: Error;
  timedOut?: boolean;
}

type AntigravityModelsAsyncCommand = () => Promise<AntigravityModelsCommandResult>;

function configuredAntigravityBin(deps: ProbeDeps = {}): string | null {
  const env = deps.env ?? ambientProcessEnv();
  const raw = env[ANTIGRAVITY_BIN_ENV]?.trim();
  return raw ? raw : null;
}

function lookupAntigravityCommand(deps: ProbeDeps = {}): CommandLookup {
  const explicit = configuredAntigravityBin(deps);
  if (explicit) {
    if (/[\\/]/.test(explicit)) return { command: explicit };
    return lookupCommandOnPath(explicit, deps);
  }
  return lookupCommandOnPath("agy", deps);
}

async function lookupAntigravityCommandAsync(deps: ProbeDeps = {}): Promise<CommandLookup> {
  const explicit = configuredAntigravityBin(deps);
  if (explicit) {
    if (/[\\/]/.test(explicit)) return { command: explicit };
    return lookupCommandOnPathAsync(explicit, deps);
  }
  return lookupCommandOnPathAsync("agy", deps);
}

export function resolveAntigravityCommand(deps: ProbeDeps = {}): string | null {
  return lookupAntigravityCommand(deps).command;
}

export async function resolveAntigravityCommandAsync(deps: ProbeDeps = {}): Promise<string | null> {
  return (await lookupAntigravityCommandAsync(deps)).command;
}

export function probeAntigravity(deps: ProbeDeps = {}): RuntimeProbeResult {
  const { command, missReason, timing } = lookupAntigravityCommand(deps);
  const lookupTiming = formatCommandLookupTiming(timing);
  const timingFields = lookupTiming ? { lookupTiming } : {};
  if (!command) {
    return {
      available: false,
      unavailableReason: missReason,
      ...timingFields,
      ...(lookupTiming ? { diagnostic: `lookup: ${lookupTiming}` } : {}),
    };
  }
  return {
    available: true,
    version: readCommandVersion(command, [], deps) ?? undefined,
    ...timingFields,
  };
}

export function buildAntigravitySpawnSpec(
  agyCommand: string | null,
  args: string[],
  deps: WindowsLaunchDeps = {},
): DirectLaunch {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return { command: agyCommand ?? "agy", args, shell: false };
  if (!agyCommand || !/[\\/]/.test(agyCommand)) {
    return resolveRuntimeLaunch("antigravity", agyCommand ?? "agy", args, deps);
  }
  return resolveWindowsDirectLaunch("antigravity", agyCommand, args, deps);
}

export function resolveAntigravitySpawn(
  commandArgs: string[],
  deps: ProbeDeps = {},
): DirectLaunch {
  const command = resolveAntigravityCommand(deps);
  return buildAntigravitySpawnSpec(command, commandArgs, deps);
}

export function shouldPassAntigravityEffort(model: string | null | undefined, effort: string | null | undefined): boolean {
  const normalizedEffort = effort?.trim().toLowerCase() ?? "";
  if (!normalizedEffort || !ANTIGRAVITY_EFFORT_SET.has(normalizedEffort)) return false;
  const normalizedModel = model?.trim() ?? "";
  if (!normalizedModel || normalizedModel === "default") return true;
  if (ANTIGRAVITY_EFFORT_SUFFIX_RE.test(normalizedModel)) return false;
  if (ANTIGRAVITY_NO_EFFORT_MODEL_RE.test(normalizedModel)) return false;
  return true;
}

export function buildAntigravityArgs(ctx: SpawnContext): string[] {
  const launchRuntimeFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(ctx.config));
  const args = [
    // Piped stdin selects headless mode; do not pass bare `--print` before
    // flags because `agy` treats the next token as the prompt argument.
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
  ];

  const printTimeout = launchRuntimeFields.envVars?.ANTIGRAVITY_PRINT_TIMEOUT?.trim();
  if (printTimeout) {
    args.push("--print-timeout", printTimeout);
  }

  const model = launchRuntimeFields.model?.trim();
  if (model && model !== "default") {
    args.push("--model", model);
  }

  const effort = launchRuntimeFields.reasoningEffort?.trim().toLowerCase();
  if (effort && shouldPassAntigravityEffort(model, effort)) {
    args.push("--effort", effort);
  }

  if (ctx.config.sessionId) {
    args.push("--conversation", ctx.config.sessionId);
  }

  return args;
}

export function encodeAntigravityStdinMessage(text: string): string {
  return JSON.stringify({
    event: "user",
    message: { content: text },
  });
}

export function buildAntigravityManagedMcpConfig(
  config: Record<string, unknown>,
  managedMcp: { name: string; url: string },
): Record<string, unknown> {
  return {
    ...config,
    mcpServers: {
      ...(config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers)
        ? config.mcpServers as Record<string, unknown>
        : {}),
      [managedMcp.name]: {
        serverUrl: managedMcp.url,
        transport: "http",
      },
    },
  };
}

/**
 * Parse `agy models` stdout into a RuntimeModelSet.
 *
 * `agy models` outputs lines of `<model_id><whitespace><Display Name>`, where
 * reasoning-capable models appear as effort-suffixed variants such as:
 *   gemini-4-neon-high     Gemini 4 Neon (High)
 *   gemini-4-neon-xhigh    Gemini 4 Neon (XHigh)
 *   gemini-4-neon-medium   Gemini 4 Neon (Medium)
 *   gemini-4-neon-low      Gemini 4 Neon (Low)
 *
 * Grouping effort variants into base models with `supportedReasoningEfforts`
 * mirrors Codex's model+effort picker while `agy --model <base> --effort <lvl>`
 * resolves the exact variant cleanly at launch.
 */
export function parseAntigravityModelsOutput(output: string): RuntimeModelSet | null {
  const stripAnsi = (value: string) => value.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "");
  const orderedIds: string[] = [];
  const grouped = new Map<string, {
    id: string;
    label: string;
    efforts: string[];
    defaultEffort?: string;
  }>();

  for (const rawLine of stripAnsi(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^fetching available models/i.test(line)) continue;
    if (/^(?:error|warning|failed|no models available)/i.test(line)) continue;

    const match = line.match(/^(\S+)(?:\s+(.+))?$/);
    if (!match) continue;
    const rawId = match[1]?.trim();
    if (!rawId || rawId.startsWith("-")) continue;
    const rawLabel = match[2]?.trim() || rawId;

    const idEffortMatch = rawId.match(/^(.+)-(low|medium|high|xhigh|max)$/i);
    const labelEffortMatch = rawLabel.match(ANTIGRAVITY_LABEL_EFFORT_SUFFIX_RE);
    const effortFromId = idEffortMatch?.[2]?.toLowerCase();
    const effortFromLabel = labelEffortMatch?.[2]?.toLowerCase();

    if (idEffortMatch && effortFromId && (!labelEffortMatch || effortFromLabel === effortFromId)) {
      const baseId = idEffortMatch[1]!.trim();
      const baseLabel = labelEffortMatch ? labelEffortMatch[1]!.trim() : rawLabel;
      let entry = grouped.get(baseId);
      if (!entry) {
        entry = {
          id: baseId,
          label: baseLabel || baseId,
          efforts: [],
          defaultEffort: effortFromId,
        };
        grouped.set(baseId, entry);
        orderedIds.push(baseId);
      }
      if (!entry.efforts.includes(effortFromId)) {
        entry.efforts.push(effortFromId);
      }
      continue;
    }

    if (!grouped.has(rawId)) {
      grouped.set(rawId, {
        id: rawId,
        label: rawLabel,
        efforts: [],
      });
      orderedIds.push(rawId);
    }
  }

  if (orderedIds.length === 0) return null;

  const models: RuntimeModelInfo[] = [
    {
      id: "default",
      label: "Configured Default / Auto",
      supportedReasoningEfforts: [...ANTIGRAVITY_SUPPORTED_EFFORTS],
      verified: "launchable",
    },
  ];

  for (const id of orderedIds) {
    const entry = grouped.get(id)!;
    if (entry.id === "default") continue;
    models.push({
      id: entry.id,
      label: entry.label,
      ...(entry.efforts.length > 0 ? { supportedReasoningEfforts: entry.efforts } : {}),
      ...(entry.defaultEffort && entry.efforts.includes(entry.defaultEffort)
        ? { defaultReasoningEffort: entry.defaultEffort }
        : {}),
      verified: "launchable",
    });
  }

  return { models, default: "default" };
}

export function buildAntigravityModelProbeEnv(deps: ProbeDeps = {}): NodeJS.ProcessEnv {
  const baseEnv: NodeJS.ProcessEnv = {
    ...(deps.env ?? ambientProcessEnv()),
    FORCE_COLOR: "0",
    NO_COLOR: "1",
  };
  for (const [key, value] of Object.entries(ANTIGRAVITY_ENV_OVERRIDES)) {
    if (value === undefined) delete baseEnv[key];
    else baseEnv[key] = value;
  }
  return withWindowsUserEnvironment(baseEnv, deps);
}

export interface AntigravityModelsProbeOptions {
  timeoutMs?: number;
  command?: string;
  args?: string[];
  maxOutputBytes?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  killTree?: (pid: number, platform: NodeJS.Platform) => void;
}

export function killAntigravityProbeTree(pid: number, platform: NodeJS.Platform): void {
  try {
    if (platform === "win32") {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        env: ambientProcessEnv(),
      }).on("error", () => {});
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // already gone
  }
}

export function runAntigravityModelsCommandAsync(
  options: AntigravityModelsProbeOptions = {},
): Promise<AntigravityModelsCommandResult> {
  const {
    timeoutMs = ANTIGRAVITY_MODEL_DETECTION_TIMEOUT_MS,
    maxOutputBytes = ANTIGRAVITY_MODEL_PROBE_MAX_OUTPUT_BYTES,
    platform = process.platform,
    killTree = killAntigravityProbeTree,
  } = options;
  const env = options.env ?? buildAntigravityModelProbeEnv({ platform });
  const launch = options.command !== undefined
    ? { command: options.command, args: options.args ?? ["models"], env }
    : resolveAntigravitySpawn(options.args ?? ["models"], { platform, env });

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let child: ReturnType<typeof spawn>;

    const finish = (result: AntigravityModelsCommandResult) => {
      if (settled) return;
      settled = true;
      clearClockTimeout(timer);
      resolve(result);
    };

    const terminate = () => {
      if (child?.pid) killTree(child.pid, platform);
      else child?.kill("SIGKILL");
    };

    const timer = setClockTimeout(() => {
      timedOut = true;
      terminate();
      finish({ status: null, timedOut: true });
    }, timeoutMs);

    try {
      child = spawn(launch.command, launch.args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: launch.env ?? env,
        shell: false,
        windowsHide: true,
        detached: platform !== "win32",
      });
    } catch (error) {
      finish({ status: null, error: error instanceof Error ? error : new Error(String(error)) });
      return;
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled || overflowed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxOutputBytes) {
        overflowed = true;
        terminate();
        finish({ status: null, error: new Error(`antigravity models output exceeded ${maxOutputBytes} bytes`) });
        return;
      }
      chunks.push(buf);
    });
    // Drain stderr so the child cannot block on a full stderr pipe.
    child.stderr?.resume();

    child.on("error", (error) => {
      finish({ status: null, error });
    });

    child.on("close", (code) => {
      if (timedOut) {
        finish({ status: null, timedOut: true });
        return;
      }
      if (overflowed) return;
      finish({ status: code, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

export async function detectAntigravityModelSource(
  runCommand: AntigravityModelsAsyncCommand = () => runAntigravityModelsCommandAsync(),
): Promise<RuntimeModelSourceOutcome> {
  const result = await runCommand();
  if (result.timedOut) return { kind: "error", retryable: true, code: "detect_timeout" };
  if (result.error || result.status !== 0) {
    return { kind: "error", retryable: true };
  }
  return runtimeModelSourceOutcomeFromSet(parseAntigravityModelsOutput(String(result.stdout || "")));
}

/**
 * Antigravity CLI (`agy`) persistent stream-json driver.
 *
 * Uses `--input-format stream-json --output-format stream-json` over a
 * persistent child process (modeled on ClaudeDriver). Each user turn is sent as
 * one NDJSON line on stdin (`{"event":"user","message":{"content":"..."}}`),
 * and `agy` emits structured `init`, `step_update`, and `result` events on
 * stdout. Sessions persist in Antigravity's native store and resume by
 * `--conversation <conversation_id>`.
 */
export class AntigravityDriver implements RuntimeDriver {
  readonly id = "antigravity";
  readonly lifecycle = {
    kind: "persistent",
    stdin: "direct",
    inFlightWake: "steer",
  } as const;
  readonly communication = {
    chat: "slock_cli",
    runtimeControl: "none",
  } as const;
  readonly session = {
    recovery: "resume_or_fresh",
  } as const;
  readonly model = {
    detectedModelsVerifiedAs: "launchable",
    toLaunchSpec: (modelId: string) => ({
      args: modelId && modelId !== "default" ? ["--model", modelId] : [],
    }),
  } as const;
  readonly supportsStdinNotification = true;
  readonly busyDeliveryMode = "direct" as const;
  readonly liveSessionReadyAt = "turn_end" as const;

  private readonly eventNormalizer = new AntigravityEventNormalizer();

  probe(): RuntimeProbeResult {
    return probeAntigravity();
  }

  async spawn(ctx: SpawnContext): Promise<SpawnResult> {
    const managedMcp = await prepareManagedMcpRuntimeProxy({
      agentId: ctx.agentId,
      launchId: ctx.launchId,
      serverUrl: ctx.config.serverUrl,
      agentCredentialKey: ctx.config.agentCredentialKey,
    });
    if (managedMcp) {
      installManagedMcpRuntimeJsonOverlay({
        agentId: ctx.agentId,
        launchId: ctx.launchId,
        filePath: path.join(ctx.workingDirectory, ".agents", "mcp_config.json"),
        apply: (config) => buildAntigravityManagedMcpConfig(config, managedMcp),
      });
    }

    const { spawnEnv } = await prepareCliTransport(ctx, {
      NO_COLOR: "1",
      ...ANTIGRAVITY_ENV_OVERRIDES,
    });

    const args = buildAntigravityArgs(ctx);
    const agyCommand = await resolveAntigravityCommandAsync({
      env: spawnEnv,
      signal: ctx.launchSignal,
    });
    const launch = buildAntigravitySpawnSpec(agyCommand, args, { env: spawnEnv });

    // task #365: after the last await, right before the child exists.
    ctx.assertLaunchCurrent?.();
    if (ctx.launchSignal?.aborted) {
      throw new ProbeChildError("antigravity launch cancelled before the child was created", { code: "ABORT_ERR" });
    }
    const proc = spawnRuntimeChild(launch.command, launch.args, {
      cwd: ctx.workingDirectory,
      stdio: ["pipe", "pipe", "pipe"],
      env: launch.env ?? spawnEnv,
      shell: false,
    });

    proc.stdin?.write(encodeAntigravityStdinMessage(ctx.prompt) + "\n");

    return { process: proc };
  }

  parseLine(line: string): ParsedEvent[] {
    return this.eventNormalizer.normalizeLine(line);
  }

  get currentSessionId(): string | null {
    return this.eventNormalizer.currentSessionId;
  }

  encodeStdinMessage(
    text: string,
    _sessionId: string | null,
    _opts?: { mode?: "idle" | "busy" },
  ): string | null {
    return encodeAntigravityStdinMessage(text);
  }

  buildSystemPrompt(config: AgentConfig, _agentId: string): AxSurfaceText {
    return buildCliTransportSystemPrompt(config, {
      extraCriticalRules: [],
      supportsSubagents: true,
    });
  }

  async detectModels(): Promise<RuntimeModelSourceOutcome> {
    return detectAntigravityModelSource();
  }
}

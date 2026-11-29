import assert from "node:assert/strict";
import {
  ANTIGRAVITY_MODEL_DETECTION_TIMEOUT_MS,
  runtimeModelDetectionRequestTimeoutMs,
} from "@botiverse/raft-shared";
import {
  ANTIGRAVITY_ENV_OVERRIDES,
  AntigravityDriver,
  buildAntigravityArgs,
  buildAntigravityManagedMcpConfig,
  buildAntigravityModelProbeEnv,
  detectAntigravityModelSource,
  encodeAntigravityStdinMessage,
  parseAntigravityModelsOutput,
  probeAntigravity,
  shouldPassAntigravityEffort,
} from "./antigravity";
import type { SpawnContext } from "./types";

function makeSpawnContext(overrides: Partial<SpawnContext["config"]> = {}): SpawnContext {
  return {
    agentId: "agent-agy-1",
    standingPrompt: "standing",
    prompt: "hello",
    workingDirectory: "/tmp/agy-agent",
    slockCliPath: "/tmp/slock-cli.js",
    daemonApiKey: "daemon-token",
    config: {
      name: "AGY Agent",
      displayName: null,
      description: null,
      runtime: "antigravity",
      serverUrl: "https://slock.example",
      authToken: "agent-token",
      sessionId: null,
      model: "default",
      reasoningEffort: null,
      envVars: null,
      runtimeContext: null,
      ...overrides,
    },
  };
}

test("AntigravityDriver declares persistent stream-json lifecycle matching ClaudeDriver", () => {
  const driver = new AntigravityDriver();
  assert.equal(driver.id, "antigravity");
  assert.deepEqual(driver.lifecycle, {
    kind: "persistent",
    stdin: "direct",
    inFlightWake: "steer",
  });
  assert.equal(driver.supportsStdinNotification, true);
  assert.equal(driver.busyDeliveryMode, "direct");
  assert.equal(driver.liveSessionReadyAt, "turn_end");
  assert.equal(driver.model.detectedModelsVerifiedAs, "launchable");
  assert.deepEqual(driver.model.toLaunchSpec("default"), { args: [] });
  assert.deepEqual(driver.model.toLaunchSpec("gemini-4-neon"), { args: ["--model", "gemini-4-neon"] });
});

test("buildAntigravityArgs constructs stream-json args with model, effort, conversation, and optional timeout", () => {
  assert.deepEqual(buildAntigravityArgs(makeSpawnContext()), [
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
  ]);

  assert.deepEqual(
    buildAntigravityArgs(makeSpawnContext({
      model: "gemini-4-neon",
      reasoningEffort: "high",
      sessionId: "conv-123",
      envVars: { ANTIGRAVITY_PRINT_TIMEOUT: "15m" },
    })),
    [
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      "--print-timeout", "15m",
      "--model", "gemini-4-neon",
      "--effort", "high",
      "--conversation", "conv-123",
    ],
  );
});

test("shouldPassAntigravityEffort skips conflicting effort suffixes and orchestrator models", () => {
  assert.equal(shouldPassAntigravityEffort("default", "high"), true);
  assert.equal(shouldPassAntigravityEffort("gemini-4-neon", "xhigh"), true);
  assert.equal(shouldPassAntigravityEffort("gemini-4-neon-high", "low"), false);
  assert.equal(shouldPassAntigravityEffort("gemini-pro-orchestrator-neon", "low"), false);
  assert.equal(shouldPassAntigravityEffort("gemini-pro-orchestrator", "medium"), false);
  assert.equal(shouldPassAntigravityEffort("gemini-4-neon", "ultra"), false);
});

test("encodeAntigravityStdinMessage produces agy stream-json user event envelope", () => {
  const encoded = encodeAntigravityStdinMessage("check inbox");
  assert.deepEqual(JSON.parse(encoded), {
    event: "user",
    message: { content: "check inbox" },
  });
  const driver = new AntigravityDriver();
  assert.equal(driver.encodeStdinMessage("check inbox", "conv-1"), encoded);
});

test("parseAntigravityModelsOutput groups effort variants into base models and prepends default", () => {
  const sample = [
    "gemini-4-neon-high             Gemini 4 Neon (High)",
    "gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)",
    "gemini-4-neon-medium           Gemini 4 Neon (Medium)",
    "gemini-4-neon-low              Gemini 4 Neon (Low)",
    "gemini-pro-orchestrator-neon   Orchestrator (Neon)",
    "claude-opus-5-5-low            Claude Opus 5.5 (Low)",
    "claude-opus-5-5-high           Claude Opus 5.5 (High)",
  ].join("\n");

  const parsed = parseAntigravityModelsOutput(sample);
  assert.ok(parsed);
  assert.equal(parsed.default, "default");
  assert.deepEqual(parsed.models, [
    {
      id: "default",
      label: "Configured Default / Auto",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      verified: "launchable",
    },
    {
      id: "gemini-4-neon",
      label: "Gemini 4 Neon",
      supportedReasoningEfforts: ["high", "xhigh", "medium", "low"],
      defaultReasoningEffort: "high",
      verified: "launchable",
    },
    {
      id: "gemini-pro-orchestrator-neon",
      label: "Orchestrator (Neon)",
      verified: "launchable",
    },
    {
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5",
      supportedReasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "low",
      verified: "launchable",
    },
  ]);
});

test("detectAntigravityModelSource maps command outcomes to closed RuntimeModelSourceOutcome", async () => {
  const live = await detectAntigravityModelSource(async () => ({
    status: 0,
    stdout: "gemini-3.8-flash-low  Gemini 3.8 Flash (Low)\n",
  }));
  assert.equal(live.kind, "live");
  assert.equal(live.value.models[1]?.id, "gemini-3.8-flash");

  assert.deepEqual(
    await detectAntigravityModelSource(async () => ({ status: null, timedOut: true })),
    { kind: "error", retryable: true, code: "detect_timeout" },
  );
  assert.deepEqual(
    await detectAntigravityModelSource(async () => ({ status: 1, stdout: "" })),
    { kind: "error", retryable: true },
  );
  assert.deepEqual(
    await detectAntigravityModelSource(async () => ({ status: 0, stdout: "" })),
    { kind: "no_models" },
  );
  assert.ok(runtimeModelDetectionRequestTimeoutMs("antigravity") > ANTIGRAVITY_MODEL_DETECTION_TIMEOUT_MS);
});

test("buildAntigravityModelProbeEnv strips SSH and nested Antigravity session env vars", () => {
  const env = buildAntigravityModelProbeEnv({
    env: {
      PATH: "/usr/bin",
      SSH_CLIENT: "1.2.3.4",
      SSH_TTY: "/dev/pts/1",
      ANTIGRAVITY_AGENT: "1",
      ANTIGRAVITY_CONVERSATION_ID: "conv-parent",
      ANTIGRAVITY_APP_DATA_DIR: "/home/admin/.gemini/antigravity-cli",
    },
    platform: "linux",
  });
  assert.equal(env.SSH_CLIENT, undefined);
  assert.equal(env.SSH_TTY, undefined);
  assert.equal(env.ANTIGRAVITY_AGENT, undefined);
  assert.equal(env.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(env.ANTIGRAVITY_APP_DATA_DIR, "/home/admin/.gemini/antigravity-cli");
  assert.equal("ANTIGRAVITY_LS_ADDRESS" in ANTIGRAVITY_ENV_OVERRIDES, true);
});

test("probeAntigravity respects explicit ANTIGRAVITY_BIN override", () => {
  const result = probeAntigravity({
    env: { ANTIGRAVITY_BIN: "/custom/bin/agy" },
    execFileSyncFn: ((cmd: string, args: string[]) => {
      assert.equal(cmd, "/custom/bin/agy");
      assert.deepEqual(args, ["--version"]);
      return "1.5.10\n";
    }) as any,
  });
  assert.deepEqual(result, { available: true, version: "1.5.10" });
});

test("buildAntigravityManagedMcpConfig preserves existing servers and adds http managed server", () => {
  const config = buildAntigravityManagedMcpConfig(
    { mcpServers: { existing: { command: "npx" } } },
    { name: "raft", url: "http://127.0.0.1:9999/mcp" },
  );
  assert.deepEqual(config, {
    mcpServers: {
      existing: { command: "npx" },
      raft: { serverUrl: "http://127.0.0.1:9999/mcp", transport: "http" },
    },
  });
});

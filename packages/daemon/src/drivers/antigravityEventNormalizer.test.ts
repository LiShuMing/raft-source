import assert from "node:assert/strict";
import { AntigravityEventNormalizer, antigravityToolOutcome } from "./antigravityEventNormalizer";

test("normalizes init, streamed agent response, tool call/output, and cumulative result telemetry", () => {
  const normalizer = new AntigravityEventNormalizer();

  const initEvents = normalizer.normalizeLine(JSON.stringify({
    event: "init",
    conversation_id: "conv-1",
    init: { model: "gemini-4-neon", cwd: "/tmp", tools: ["run_command"] },
  }));
  assert.deepEqual(initEvents, [{ kind: "session_init", sessionId: "conv-1" }]);
  assert.equal(normalizer.currentSessionId, "conv-1");

  const toolActive = normalizer.normalizeLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "conv-1",
      step_index: 2,
      state: "ACTIVE",
      step_type: "tool",
      tool_name: "run_command",
      tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" } },
    },
  }));
  assert.deepEqual(toolActive, [
    {
      kind: "tool_call",
      name: "run_command",
      input: { CommandLine: "echo hi" },
      callId: "step-2",
    },
  ]);

  const toolDone = normalizer.normalizeLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "conv-1",
      step_index: 2,
      state: "DONE",
      step_type: "tool",
      tool_name: "run_command",
      duration_seconds: 0.411,
      tool_info: {
        name: "run_command",
        parameters: { CommandLine: "echo hi" },
        output: "Command exited with code 0.\n\nCommand output:\nhi\n",
      },
    },
  }));
  assert.deepEqual(toolDone, [
    {
      kind: "tool_output",
      name: "run_command",
      callId: "step-2",
      ok: true,
      exitCode: 0,
      durationMs: 411,
    },
  ]);

  const textDelta = normalizer.normalizeLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "conv-1",
      step_index: 3,
      state: "DONE",
      step_type: "agent_response",
      text_delta: "DONE1\n",
      duration_seconds: 2.5,
    },
  }));
  assert.deepEqual(textDelta, [{ kind: "text", text: "DONE1\n" }]);

  // Result must NOT duplicate streamed text_delta, and reports cumulative_session usage + turn_end.
  const resultEvents = normalizer.normalizeLine(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-1",
      status: "SUCCESS",
      response: "DONE1\n",
      duration_seconds: 3.2,
      num_turns: 1,
      usage: {
        input_tokens: 1000,
        output_tokens: 50,
        thinking_tokens: 20,
        cache_read_tokens: 500,
        total_tokens: 1050,
      },
    },
  }));
  assert.deepEqual(resultEvents, [
    {
      kind: "telemetry",
      name: "token_usage",
      source: "antigravity_result_usage",
      usageKind: "cumulative_session",
      sessionId: "conv-1",
      attrs: {
        inputTokens: 1000,
        outputTokens: 50,
        thinkingTokens: 20,
        cachedInputTokens: 500,
        totalTokens: 1050,
        durationMs: 3200,
        numTurns: 1,
        resultStatus: "SUCCESS",
      },
    },
    { kind: "turn_end", sessionId: "conv-1" },
  ]);
});

test("emits result.response when no text_delta was streamed during the turn", () => {
  const normalizer = new AntigravityEventNormalizer();
  normalizer.normalizeLine(JSON.stringify({ event: "init", conversation_id: "conv-2" }));

  const events = normalizer.normalizeLine(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-2",
      status: "SUCCESS",
      response: "Final answer",
      duration_seconds: 1.0,
      num_turns: 1,
    },
  }));
  assert.deepEqual(events, [
    { kind: "text", text: "Final answer" },
    { kind: "turn_end", sessionId: "conv-2" },
  ]);
});

test("normalizes error results and classifies rate-limit / quota-exhausted provider limits", () => {
  const normalizer = new AntigravityEventNormalizer();

  const rateLimited = normalizer.normalizeLine(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-3",
      status: "ERROR",
      error: "HTTP 429 rate limited, please retry later",
      finished_reason: "error",
    },
  }));
  assert.deepEqual(rateLimited, [
    { kind: "session_init", sessionId: "conv-3" },
    {
      kind: "error",
      message: "HTTP 429 rate limited, please retry later",
      nativeReasonPresent: true,
      reasonProvenance: "runtime_error_event",
      providerLimit: { kind: "transient_rate_limit" },
    },
    { kind: "turn_end", sessionId: "conv-3" },
  ]);

  const quotaExhausted = normalizer.normalizeLine(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-3",
      status: "ERROR",
      error: "Quota exceeded for this account",
      finished_reason: "error",
    },
  }));
  assert.deepEqual(quotaExhausted, [
    {
      kind: "error",
      message: "Quota exceeded for this account",
      nativeReasonPresent: true,
      reasonProvenance: "runtime_error_event",
      providerLimit: { kind: "quota_exhausted" },
    },
    { kind: "turn_end", sessionId: "conv-3" },
  ]);
});

test("emits tool_call before tool_output if DONE arrives without a prior ACTIVE step", () => {
  const normalizer = new AntigravityEventNormalizer();
  normalizer.normalizeLine(JSON.stringify({ event: "init", conversation_id: "conv-4" }));

  const events = normalizer.normalizeLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "conv-4",
      step_index: 5,
      state: "DONE",
      step_type: "tool",
      tool_name: "view_file",
      duration_seconds: 0.05,
      tool_info: { name: "view_file", parameters: { Path: "/tmp/a.ts" }, output: "ok" },
    },
  }));
  assert.deepEqual(events, [
    { kind: "tool_call", name: "view_file", input: { Path: "/tmp/a.ts" }, callId: "step-5" },
    { kind: "tool_output", name: "view_file", callId: "step-5", ok: true, durationMs: 50 },
  ]);
});

test("antigravityToolOutcome distinguishes non-zero command exit from tool execution failure", () => {
  assert.deepEqual(
    antigravityToolOutcome(
      { state: "DONE" },
      { output: "Command exited with code 2.\nstderr: fail" },
    ),
    { ok: true, exitCode: 2 },
  );
  assert.deepEqual(
    antigravityToolOutcome({ state: "ERROR" }, { output: "" }),
    { ok: false },
  );
});

test("ignores non-JSON diagnostic lines cleanly", () => {
  const normalizer = new AntigravityEventNormalizer();
  assert.deepEqual(normalizer.normalizeLine('warning: conversation "old" not found'), []);
  assert.deepEqual(normalizer.normalizeLine(""), []);
});

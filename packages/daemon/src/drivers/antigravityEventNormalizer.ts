import type { ParsedEvent } from "./types";

type TelemetryAttrs = Extract<ParsedEvent, { kind: "telemetry" }>["attrs"];

const QUOTA_EXHAUSTED_PATTERNS = [
  /\bquota\b[^.\n]{0,60}\b(?:exceeded|exhausted|depleted|limit)\b/i,
  /\breached your\b[^.\n]{0,60}\blimit\b/i,
  /\bout of usage credits\b/i,
  /\bbilling\b[^.\n]{0,40}\b(?:limit|error|required)\b/i,
];

const TRANSIENT_RATE_LIMIT_PATTERNS = [
  /\brate limit(?:ed)?\b/i,
  /\btoo many requests\b/i,
  /\bresource[_\s-]?exhausted\b/i,
  /\b(?:http|status)\s+429\b/i,
];

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finiteString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function rawNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function withDefined(attrs: Record<string, unknown>): TelemetryAttrs {
  return Object.fromEntries(
    Object.entries(attrs).filter(([, value]) => value !== undefined),
  ) as TelemetryAttrs;
}

function classifyAntigravityProviderLimit(
  message: string,
): { kind: "quota_exhausted" | "transient_rate_limit" } | undefined {
  if (QUOTA_EXHAUSTED_PATTERNS.some((pattern) => pattern.test(message))) {
    return { kind: "quota_exhausted" };
  }
  if (TRANSIENT_RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(message))) {
    return { kind: "transient_rate_limit" };
  }
  return undefined;
}

/**
 * Derive tool completion outcome from an Antigravity `step_update` of type `tool`.
 * A shell command that exited non-zero still executed cleanly as a tool call
 * (`ok: true`, `exitCode: N`), matching ClaudeEventNormalizer's convention.
 */
export function antigravityToolOutcome(
  update: Record<string, unknown>,
  toolInfo: Record<string, unknown> | null,
): { ok: boolean; exitCode?: number } {
  const state = finiteString(update.state)?.toUpperCase();
  if (state === "ERROR" || state === "CANCELED" || state === "CANCELLED") {
    return { ok: false };
  }
  if (finiteString(update.error) || finiteString(toolInfo?.error)) {
    return { ok: false };
  }
  const output = typeof toolInfo?.output === "string" ? toolInfo.output : "";
  const exitMatch = /\bCommand exited with code (\d+)\b/i.exec(output)
    ?? /^Exit code (\d+)\b/m.exec(output);
  if (exitMatch) {
    return { ok: true, exitCode: Number(exitMatch[1]) };
  }
  return { ok: true };
}

function parseAntigravityResultUsageTelemetry(
  result: Record<string, unknown>,
  sessionId: string | null,
): Extract<ParsedEvent, { kind: "telemetry" }> | null {
  const usage = asRecord(result.usage);
  const durationSeconds = finiteNumber(result.duration_seconds);
  const numTurns = finiteNumber(result.num_turns);
  const inputTokens = finiteNumber(usage?.input_tokens);
  const outputTokens = finiteNumber(usage?.output_tokens);
  const thinkingTokens = finiteNumber(usage?.thinking_tokens);
  const cachedInputTokens = finiteNumber(usage?.cache_read_tokens);
  const totalTokens = finiteNumber(usage?.total_tokens);

  const hasUsage = usage !== null && [
    inputTokens,
    outputTokens,
    thinkingTokens,
    cachedInputTokens,
    totalTokens,
  ].some((value) => value !== undefined && value > 0);
  if (!hasUsage) return null;

  const attrs = withDefined({
    inputTokens,
    outputTokens,
    thinkingTokens,
    cachedInputTokens,
    totalTokens: totalTokens ?? ((inputTokens ?? 0) + (outputTokens ?? 0)),
    durationMs: durationSeconds !== undefined ? Math.round(durationSeconds * 1000) : undefined,
    numTurns,
    resultStatus: finiteString(result.status),
    finishedReason: finiteString(result.finished_reason),
  });
  if (Object.keys(attrs).length === 0) return null;

  return {
    kind: "telemetry",
    name: "token_usage",
    source: "antigravity_result_usage",
    usageKind: "cumulative_session",
    ...(sessionId ? { sessionId } : {}),
    attrs,
  };
}

/**
 * Normalizes NDJSON lines emitted by `agy --input-format stream-json --output-format stream-json`.
 *
 * Observed wire envelope shapes (`agy` 1.5.x):
 * - `{"event":"init","conversation_id":"<uuid>","init":{"model":"...","cwd":"...","tools":[...]}}`
 * - `{"event":"step_update","step_update":{"conversation_id":"...","step_index":N,"state":"ACTIVE"|"DONE"|"ERROR","step_type":"user_input"|"system_message"|"agent_response"|"tool",...}}`
 * - `{"event":"result","result":{"conversation_id":"...","status":"SUCCESS"|"ERROR","response":"...","error":"...","duration_seconds":...,"num_turns":...,"usage":{...}}}`
 */
export class AntigravityEventNormalizer {
  private currentSession: string | null = null;
  private sessionAnnounced = false;
  private announcedToolSteps = new Set<number>();
  private turnTextEmitted = false;
  private turnErrorReported = false;

  get currentSessionId(): string | null {
    return this.currentSession;
  }

  private recordSession(candidate: string | undefined, events: ParsedEvent[]): void {
    if (!candidate) return;
    const changed = candidate !== this.currentSession;
    this.currentSession = candidate;
    if (changed || !this.sessionAnnounced) {
      this.sessionAnnounced = true;
      if (changed) {
        this.announcedToolSteps.clear();
        this.turnTextEmitted = false;
        this.turnErrorReported = false;
      }
      events.push({ kind: "session_init", sessionId: candidate });
    }
  }

  normalizeLine(line: string): ParsedEvent[] {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return [];
    }
    const envelope = asRecord(raw);
    if (!envelope) return [];

    const events: ParsedEvent[] = [];
    const eventType = finiteString(envelope.event);

    switch (eventType) {
      case "init": {
        const initObj = asRecord(envelope.init);
        const sessionId = finiteString(envelope.conversation_id)
          ?? finiteString(initObj?.conversation_id);
        this.recordSession(sessionId, events);
        break;
      }

      case "step_update": {
        const update = asRecord(envelope.step_update);
        if (!update) break;
        const sessionId = finiteString(update.conversation_id)
          ?? finiteString(envelope.conversation_id);
        this.recordSession(sessionId, events);

        const stepType = finiteString(update.step_type);
        const state = finiteString(update.state)?.toUpperCase();
        const stepIndex = finiteNumber(update.step_index);

        if (stepType === "agent_response") {
          const thinkingDelta = rawNonEmptyString(update.thinking_delta)
            ?? rawNonEmptyString(update.thought_delta);
          const textDelta = rawNonEmptyString(update.text_delta);
          if (thinkingDelta) {
            events.push({ kind: "thinking", text: thinkingDelta });
          }
          if (textDelta) {
            this.turnTextEmitted = true;
            events.push({ kind: "text", text: textDelta });
          }
          if (!thinkingDelta && !textDelta) {
            events.push({
              kind: "internal_progress",
              source: "antigravity_step_update",
              itemType: state ? `agent_response:${state.toLowerCase()}` : "agent_response",
              payloadBytes: Buffer.byteLength(line, "utf8"),
            });
          }
        } else if (stepType === "thinking" || stepType === "thought") {
          const thinkingDelta = rawNonEmptyString(update.thinking_delta)
            ?? rawNonEmptyString(update.thought_delta)
            ?? rawNonEmptyString(update.text_delta);
          if (thinkingDelta) {
            events.push({ kind: "thinking", text: thinkingDelta });
          }
        } else if (stepType === "tool") {
          const toolInfo = asRecord(update.tool_info);
          const toolName = finiteString(update.tool_name)
            ?? finiteString(toolInfo?.name)
            ?? "unknown_tool";
          const callId = finiteString(update.tool_call_id)
            ?? finiteString(toolInfo?.id)
            ?? (stepIndex !== undefined ? `step-${stepIndex}` : undefined);
          const toolInput = toolInfo?.parameters ?? toolInfo?.input ?? {};
          const isTerminal = state === "DONE" || state === "ERROR" || state === "CANCELED" || state === "CANCELLED";

          const shouldAnnounceCall = stepIndex === undefined
            ? !isTerminal
            : !this.announcedToolSteps.has(stepIndex);

          if (shouldAnnounceCall) {
            if (stepIndex !== undefined) this.announcedToolSteps.add(stepIndex);
            events.push({
              kind: "tool_call",
              name: toolName,
              input: toolInput,
              ...(callId ? { callId } : {}),
            });
          }

          if (isTerminal) {
            if (stepIndex !== undefined) this.announcedToolSteps.delete(stepIndex);
            const durationSeconds = finiteNumber(update.duration_seconds);
            const durationMs = durationSeconds !== undefined ? Math.round(durationSeconds * 1000) : undefined;
            const outcome = antigravityToolOutcome(update, toolInfo);
            events.push({
              kind: "tool_output",
              name: toolName,
              ...(callId ? { callId } : {}),
              ok: outcome.ok,
              ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            });
          }
        } else if (stepType === "error") {
          const message = finiteString(update.error)
            ?? finiteString(update.text_delta)
            ?? "Antigravity step error";
          const providerLimit = classifyAntigravityProviderLimit(message);
          this.turnErrorReported = true;
          events.push({
            kind: "error",
            message,
            nativeReasonPresent: Boolean(finiteString(update.error)),
            reasonProvenance: "runtime_error_event",
            ...(providerLimit ? { providerLimit } : {}),
          });
        } else if (stepType === "user_input" || stepType === "system_message") {
          events.push({
            kind: "internal_progress",
            source: "antigravity_step_update",
            itemType: stepType,
            payloadBytes: Buffer.byteLength(line, "utf8"),
          });
        }
        break;
      }

      case "result": {
        const result = asRecord(envelope.result);
        if (!result) break;
        const resultSessionId = finiteString(result.conversation_id)
          ?? finiteString(envelope.conversation_id)
          ?? this.currentSession;
        if (resultSessionId) {
          this.recordSession(resultSessionId, events);
        }

        const status = finiteString(result.status)?.toUpperCase();
        const finishedReason = finiteString(result.finished_reason)?.toLowerCase();
        const errorText = finiteString(result.error);
        const isError = status === "ERROR" || finishedReason === "error" || Boolean(errorText);

        if (isError && !this.turnErrorReported) {
          const message = errorText
            ?? finiteString(result.response)
            ?? "Execution failed";
          const providerLimit = classifyAntigravityProviderLimit(message);
          events.push({
            kind: "error",
            message,
            nativeReasonPresent: Boolean(errorText),
            reasonProvenance: "runtime_error_event",
            ...(providerLimit ? { providerLimit } : {}),
          });
        } else if (!isError && !this.turnTextEmitted) {
          const responseText = rawNonEmptyString(result.response);
          if (responseText) {
            events.push({ kind: "text", text: responseText });
          }
        }

        const usageTelemetry = parseAntigravityResultUsageTelemetry(result, resultSessionId ?? null);
        if (usageTelemetry) events.push(usageTelemetry);

        this.announcedToolSteps.clear();
        this.turnTextEmitted = false;
        this.turnErrorReported = false;

        events.push({ kind: "turn_end", sessionId: resultSessionId || undefined });
        break;
      }
    }

    return events;
  }
}

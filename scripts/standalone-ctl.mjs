#!/usr/bin/env node
/**
 * Standalone lifecycle & maintenance helper for Raft.
 *
 * Subcommands:
 *   status              Inspect service.json, /health, /api/privacy-policy, and storage breakdown.
 *   prune [--apply]     Dry-run by default. Safely removes expired cli-transport dirs (>7d) and
 *                       rotated log backups while never deleting postgres, uploads, keys, or backups.
 *   restart             Gracefully stops the running standalone server, rotates the server log if
 *                       oversized, starts a detached instance via setsid, and verifies /health.
 *
 * Environment:
 *   RAFT_STANDALONE_DIR          State directory (default: ~/.raft-standalone)
 *   RAFT_STANDALONE_HOST         Bind host (default: 127.0.0.1)
 *   RAFT_STANDALONE_PORT         Port (default: 5280)
 *   RAFT_STANDALONE_WEB_DIST     Web dist path (default: <repo>/packages/web/dist)
 *   RAFT_STANDALONE_HTML_PREVIEW offline-static | local-interactive (default: offline-static)
 *   RAFT_STANDALONE_LOG_FILE     Server log file (default: /tmp/raft-standalone.log)
 *   RAFT_NODE_BIN                Node binary (default: /tmp/raft-node24/bin/node if present else process.execPath)
 */
import { spawn } from "node:child_process";
import { existsSync, openSync, closeSync, renameSync, statSync, unlinkSync } from "node:fs";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_DIR = path.join(REPO_ROOT, "packages", "server");
const DEFAULT_WEB_DIST = path.join(REPO_ROOT, "packages", "web", "dist");
const DAEMON_RUNNER_ENTRY = path.join(REPO_ROOT, "packages", "daemon", "dist", "standaloneRunner.js");
const REPO_STATE_DIR = path.join(REPO_ROOT, ".raft-standalone");

function resolveDefaultStateDir() {
  if (process.env.RAFT_STANDALONE_DIR?.trim()) return path.resolve(process.env.RAFT_STANDALONE_DIR.trim());
  // Prefer an active repo-local `.raft-standalone` profile (created by `start.sh` or local deploy)
  // over `~/.raft-standalone` so operator commands target the actual running state dir.
  if (existsSync(path.join(REPO_STATE_DIR, "service.json")) || existsSync(REPO_STATE_DIR)) {
    return REPO_STATE_DIR;
  }
  return path.join(os.homedir(), ".raft-standalone");
}

const stateDir = resolveDefaultStateDir();
const envPort = process.env.RAFT_STANDALONE_PORT?.trim();
const envHost = process.env.RAFT_STANDALONE_HOST?.trim();
const envWebDist = process.env.RAFT_STANDALONE_WEB_DIST?.trim();
const envHtmlPreview = process.env.RAFT_STANDALONE_HTML_PREVIEW?.trim();
const logFile = process.env.RAFT_STANDALONE_LOG_FILE?.trim() || "/tmp/raft-standalone.log";
const nodeBin = process.env.RAFT_NODE_BIN?.trim()
  || (existsSync("/tmp/raft-node24/bin/node") ? "/tmp/raft-node24/bin/node" : process.execPath);

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let index = -1;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(1)} ${units[index]}`;
}

async function dirSizeBytes(target, maxDepth = 8) {
  if (maxDepth < 0) return 0;
  let info;
  try {
    info = await lstat(target);
  } catch {
    return 0;
  }
  if (info.isSymbolicLink()) return 0;
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  let total = 0;
  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const child = path.join(target, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) {
      try { total += (await lstat(child)).size; } catch { /* ignore */ }
    } else if (entry.isDirectory()) {
      total += await dirSizeBytes(child, maxDepth - 1);
    }
  }
  return total;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readServiceState() {
  try {
    return JSON.parse(await readFile(path.join(stateDir, "service.json"), "utf8"));
  } catch {
    return null;
  }
}

async function fetchJson(url, timeoutMs = 3_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, status: res.status, body: await res.json() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

function rotateLogIfNeeded(filePath, maxBytes = 20 * 1024 * 1024, maxFiles = 3) {
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size < maxBytes) return false;
    for (let i = maxFiles; i >= 1; i -= 1) {
      const target = `${filePath}.${i}`;
      if (i === maxFiles) {
        try { unlinkSync(target); } catch { /* ignore */ }
        continue;
      }
      try { renameSync(target, `${filePath}.${i + 1}`); } catch { /* ignore */ }
    }
    renameSync(filePath, `${filePath}.1`);
    return true;
  } catch {
    return false;
  }
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h${mins % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24}h`;
}

function buildFreshnessCheck(state) {
  const startedMs = state?.startedAt ? Date.parse(state.startedAt) : Number.NaN;
  const artifacts = [
    ["daemon", DAEMON_RUNNER_ENTRY],
    ["web", path.join(envWebDist ? path.resolve(envWebDist) : (state?.webDist || DEFAULT_WEB_DIST), "index.html")],
  ];
  let newestMs = 0;
  let newestLabel = null;
  for (const [label, file] of artifacts) {
    try {
      const mtimeMs = statSync(file).mtimeMs;
      if (mtimeMs > newestMs) {
        newestMs = mtimeMs;
        newestLabel = label;
      }
    } catch { /* missing artifact */ }
  }
  if (!Number.isFinite(startedMs) || newestMs === 0) return "unknown";
  if (newestMs > startedMs + 1_000) {
    return `STALE (${newestLabel} built ${new Date(newestMs).toISOString()} > server started ${state.startedAt}; restart required)`;
  }
  return `up to date (uptime ${formatDuration(Date.now() - startedMs)})`;
}

async function readOarSessionSnapshots() {
  const computersDir = path.join(stateDir, "computers");
  const rows = [];
  try {
    for (const comp of await readdir(computersDir, { withFileTypes: true })) {
      if (!comp.isDirectory()) continue;
      const summaryDir = path.join(computersDir, comp.name, "agent-session-summaries");
      let entries;
      try { entries = await readdir(summaryDir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(await readFile(path.join(summaryDir, entry.name), "utf8"));
          rows.push({
            agentId: entry.name.replace(/\.json$/, "").slice(0, 8),
            runtime: parsed.runtime ?? "?",
            sessionId: String(parsed.sessionId ?? "?").slice(0, 8),
            tokens: parsed.context?.tokens ?? null,
            window: parsed.context?.window ?? null,
            turns: parsed.turns?.count ?? 0,
            compactions: parsed.compactions?.count ?? 0,
            startedAt: parsed.startedAt ?? null,
            lastActivityAt: parsed.lastActivityAt ?? parsed.updatedAt ?? null,
          });
        } catch { /* ignore unreadable summary */ }
      }
    }
  } catch { /* ignore */ }
  return rows;
}

async function cmdStatus() {
  const state = await readServiceState();
  const pidAlive = state?.pid ? isPidAlive(state.pid) : false;
  const effectivePort = Number(envPort || state?.port || "5280");
  const origin = `http://127.0.0.1:${effectivePort}`;
  const health = await fetchJson(`${origin}/health`);
  const policy = await fetchJson(`${origin}/api/privacy-policy`);

  const buckets = [
    ["postgres/base", path.join(stateDir, "postgres", "base")],
    ["postgres/pg_wal", path.join(stateDir, "postgres", "pg_wal")],
    ["uploads", path.join(stateDir, "uploads")],
    ["computers", path.join(stateDir, "computers")],
    ["packages", path.join(stateDir, "packages")],
    ["deployments", path.join(stateDir, "deployments")],
    ["backups", path.join(stateDir, "backups")],
    ["validation", path.join(stateDir, "validation")],
  ];

  console.log(`State directory : ${stateDir}`);
  console.log(`Service state   : ${state ? `pid=${state.pid} (${pidAlive ? "alive" : "stale"}) port=${state.port} host=${state.host ?? "?"} htmlPreview=${state.htmlPreview ?? "?"} startedAt=${state.startedAt ?? "?"}` : "none"}`);
  console.log(`Build freshness : ${buildFreshnessCheck(state)}`);
  console.log(`Health (${origin}/health) : ${health.ok ? JSON.stringify(health.body) : `unreachable (${health.error ?? health.status})`}`);
  if (policy.ok) {
    console.log(`Privacy policy  : mode=${policy.body.deploymentMode} htmlPreview=${policy.body.htmlPreview}`);
  }
  const sessions = await readOarSessionSnapshots();
  if (sessions.length > 0) {
    const now = Date.now();
    console.log("\nTracked OAR agent sessions:");
    for (const s of sessions) {
      const startMs = s.startedAt ? Date.parse(s.startedAt) : Number.NaN;
      const actMs = s.lastActivityAt ? Date.parse(s.lastActivityAt) : Number.NaN;
      const age = Number.isFinite(startMs) ? formatDuration(now - startMs) : "legacy";
      const idle = Number.isFinite(actMs) ? formatDuration(now - actMs) : "?";
      const ctx = s.tokens != null ? `${Math.round(s.tokens / 1000)}k/${s.window ? `${Math.round(s.window / 1000)}k` : "?"}` : "unknown";
      console.log(`  agent=${s.agentId} rt=${s.runtime.padEnd(11)} sid=${s.sessionId} ctx=${ctx.padEnd(10)} turns=${String(s.turns).padEnd(3)} compacts=${s.compactions} age=${age.padEnd(6)} idle=${idle}`);
    }
  }
  console.log("\nStorage breakdown:");
  let total = 0;
  for (const [label, target] of buckets) {
    const bytes = await dirSizeBytes(target);
    total += bytes;
    if (bytes > 0) {
      console.log(`  ${label.padEnd(18)} ${formatBytes(bytes)}`);
    }
  }
  console.log(`  ${"TOTAL (tracked)".padEnd(18)} ${formatBytes(total)}`);
}

async function cmdPrune(apply) {
  const staleAgeMs = 7 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const candidates = [];

  // 1. Old service.log.bak-* files
  try {
    for (const entry of await readdir(stateDir, { withFileTypes: true })) {
      if (entry.isFile() && /^service\.log\.bak-/.test(entry.name)) {
        const full = path.join(stateDir, entry.name);
        const info = await lstat(full);
        candidates.push({ path: full, bytes: info.size, kind: "log_backup" });
      }
    }
  } catch { /* ignore */ }

  // 2. Stale cli-transport launch directories older than 7 days
  const computersDir = path.join(stateDir, "computers");
  try {
    for (const comp of await readdir(computersDir, { withFileTypes: true })) {
      if (!comp.isDirectory()) continue;
      const compPath = path.join(computersDir, comp.name);
      const cliTransportDir = path.join(compPath, "cli-transport");
      try {
        for (const agentDir of await readdir(cliTransportDir, { withFileTypes: true })) {
          if (!agentDir.isDirectory()) continue;
          const agentPath = path.join(cliTransportDir, agentDir.name);
          for (const launchDir of await readdir(agentPath, { withFileTypes: true })) {
            if (!launchDir.isDirectory()) continue;
            const launchPath = path.join(agentPath, launchDir.name);
            const info = await lstat(launchPath);
            if (now - info.mtimeMs > staleAgeMs) {
              const bytes = await dirSizeBytes(launchPath, 4);
              candidates.push({ path: launchPath, bytes, kind: "stale_cli_transport" });
            }
          }
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  let reclaimable = 0;
  for (const item of candidates) reclaimable += item.bytes;

  console.log(`Mode: ${apply ? "APPLY" : "DRY-RUN (pass --apply to delete)"}`);
  console.log(`Ephemeral candidates: ${candidates.length} (${formatBytes(reclaimable)})`);
  for (const item of candidates.slice(0, 20)) {
    console.log(`  [${item.kind}] ${formatBytes(item.bytes).padStart(10)}  ${item.path}`);
  }
  if (candidates.length > 20) console.log(`  ... and ${candidates.length - 20} more`);

  if (apply) {
    for (const item of candidates) {
      await rm(item.path, { recursive: true, force: true });
    }
    console.log(`Removed ${candidates.length} ephemeral item(s), reclaimed ~${formatBytes(reclaimable)}.`);
  }

  // Report operator-managed directories without touching them.
  for (const name of ["backups", "validation"]) {
    const target = path.join(stateDir, name);
    const bytes = await dirSizeBytes(target);
    if (bytes > 0) {
      console.log(`Operator-managed (untouched): ${target} (${formatBytes(bytes)})`);
    }
  }
}

async function cmdRestart() {
  const state = await readServiceState();
  // Preserve existing host/port/htmlPreview/webDist from service.json when not explicitly overridden via env.
  const effectivePort = Number(envPort || state?.port || "5280");
  const effectiveHost = envHost || state?.host || "127.0.0.1";
  const effectiveWebDist = path.resolve(envWebDist || state?.webDist || DEFAULT_WEB_DIST);
  const effectiveHtmlPreview = envHtmlPreview || state?.htmlPreview || "offline-static";

  if (state?.pid && isPidAlive(state.pid)) {
    console.log(`Stopping standalone server PID ${state.pid}...`);
    process.kill(state.pid, "SIGTERM");
    for (let i = 0; i < 30; i += 1) {
      if (!isPidAlive(state.pid)) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (isPidAlive(state.pid)) {
      throw new Error(`PID ${state.pid} did not exit within 30s`);
    }
  }

  if (rotateLogIfNeeded(logFile)) {
    console.log(`Rotated oversized server log: ${logFile}`);
  }

  const outFd = openSync(logFile, "a", 0o600);
  try {
    const child = spawn("setsid", [
      nodeBin,
      "--import",
      "@oxc-node/core/register",
      "src/standalone.ts",
    ], {
      cwd: SERVER_DIR,
      detached: true,
      stdio: ["ignore", outFd, outFd],
      env: {
        ...process.env,
        NODE_ENV: "production",
        RAFT_STANDALONE_DIR: stateDir,
        RAFT_STANDALONE_HOST: effectiveHost,
        RAFT_STANDALONE_PORT: String(effectivePort),
        RAFT_STANDALONE_WEB_DIST: effectiveWebDist,
        RAFT_STANDALONE_HTML_PREVIEW: effectiveHtmlPreview,
        PATH: `${path.dirname(nodeBin)}:${process.env.PATH ?? ""}`,
      },
    });
    child.unref();
    console.log(`Launched standalone server (setsid pid=${child.pid}, host=${effectiveHost}, port=${effectivePort}, htmlPreview=${effectiveHtmlPreview}) -> ${logFile}`);
  } finally {
    closeSync(outFd);
  }

  const origin = `http://127.0.0.1:${effectivePort}`;
  for (let i = 1; i <= 30; i += 1) {
    const health = await fetchJson(`${origin}/health`, 1_500);
    if (health.ok) {
      console.log(`Healthy after ${i}s: ${JSON.stringify(health.body)}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Standalone server did not become healthy at ${origin}/health within 30s`);
}

const [cmd = "status", ...rest] = process.argv.slice(2);
switch (cmd) {
  case "status":
    await cmdStatus();
    break;
  case "prune":
    await cmdPrune(rest.includes("--apply"));
    break;
  case "restart":
    await cmdRestart();
    break;
  default:
    console.error(`Usage: standalone-ctl.mjs <status|prune [--apply]|restart>`);
    process.exit(2);
}

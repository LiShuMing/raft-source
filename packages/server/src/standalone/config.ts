import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function standalonePaths(env: NodeJS.ProcessEnv = process.env) {
  const stateDir = path.resolve(env.RAFT_STANDALONE_DIR?.trim() || path.join(os.homedir(), ".raft-standalone"));
  const rawPort = env.RAFT_STANDALONE_PORT?.trim() || "5280";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("RAFT_STANDALONE_PORT must be an integer between 1 and 65535");
  }
  return {
    stateDir,
    port,
    origin: `http://127.0.0.1:${port}`,
    databaseUrl: `pglite://${path.join(stateDir, "postgres")}`,
    uploadsDir: path.join(stateDir, "uploads"),
    secretFile: path.join(stateDir, "jwt-secret"),
    providerCredentialKeyFile: path.join(stateDir, "provider-credential-key"),
    agentApiKeyHmacSecretFile: path.join(stateDir, "agent-api-key-hmac-secret"),
    inboxItemsLaunchAtFile: path.join(stateDir, "inbox-items-launch-at"),
  };
}

/** Persist the signing key across restarts. Never log it or put it in source control. */
export async function readOrCreateSigningKey(secretFile: string): Promise<string> {
  await mkdir(path.dirname(secretFile), { recursive: true, mode: 0o700 });
  const temporary = `${secretFile}.${randomBytes(12).toString("hex")}.tmp`;
  await writeFile(temporary, randomBytes(48).toString("base64url"), { flag: "wx", mode: 0o600 });
  try {
    // Publishing a complete inode avoids another launcher reading an empty key.
    await link(temporary, secretFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await unlink(temporary);
  }
  const key = (await readFile(secretFile, "utf8")).trim();
  if (key.length < 32) throw new Error(`Invalid signing key in ${secretFile}`);
  return key;
}

/** Persist the 32-byte AES-256 key for encrypting stored agent secrets across restarts. */
export async function readOrCreateProviderCredentialKey(keyFile: string): Promise<string> {
  await mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  const temporary = `${keyFile}.${randomBytes(12).toString("hex")}.tmp`;
  await writeFile(temporary, randomBytes(32).toString("base64"), { flag: "wx", mode: 0o600 });
  try {
    await link(temporary, keyFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await unlink(temporary);
  }
  const key = (await readFile(keyFile, "utf8")).trim();
  const decoded = Buffer.from(key, "base64");
  if (decoded.byteLength !== 32 || decoded.toString("base64").replace(/=+$/u, "") !== key.replace(/=+$/u, "")) {
    throw new Error(`Invalid provider credential key in ${keyFile}`);
  }
  return key;
}

/** Persist a dedicated >=32-byte HMAC secret so sk_agent_* verification uses the fast path. */
export async function readOrCreateAgentApiKeyHmacSecret(secretFile: string): Promise<string> {
  return readOrCreateSigningKey(secretFile);
}

/**
 * Persist the UTC midnight launch timestamp for RFC 081 inbox items so the
 * pre-launch / post-launch boundary stays stable across standalone restarts.
 */
export async function readOrCreateInboxItemsLaunchAt(launchFile: string, now: Date = new Date()): Promise<string> {
  await mkdir(path.dirname(launchFile), { recursive: true, mode: 0o700 });
  const initial = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const temporary = `${launchFile}.${randomBytes(12).toString("hex")}.tmp`;
  await writeFile(temporary, initial, { flag: "wx", mode: 0o600 });
  try {
    await link(temporary, launchFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await unlink(temporary);
  }
  const value = (await readFile(launchFile, "utf8")).trim();
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error(`Invalid inbox items launch timestamp in ${launchFile}`);
  }
  return value;
}

export async function configureStandalone(env: NodeJS.ProcessEnv = process.env) {
  const config = standalonePaths(env);
  // An isolated profile must never inherit a cloud database or storage target.
  env.RAFT_DEPLOYMENT_MODE = "standalone";
  env.DATABASE_URL = config.databaseUrl;
  env.PORT = String(config.port);
  env.APP_URL = config.origin;
  env.CORS_ORIGIN = config.origin;
  env.JWT_SECRET = await readOrCreateSigningKey(config.secretFile);
  env.SLOCK_PROVIDER_CREDENTIAL_KEY = await readOrCreateProviderCredentialKey(config.providerCredentialKeyFile);
  env.AGENT_API_KEY_HMAC_SECRET = await readOrCreateAgentApiKeyHmacSecret(config.agentApiKeyHmacSecretFile);
  const rawInboxLaunch = env.RAFT_INBOX_ITEMS_LAUNCH_AT?.trim();
  if (rawInboxLaunch && /^(0|false|off)$/iu.test(rawInboxLaunch)) {
    delete env.RAFT_INBOX_ITEMS_LAUNCH_AT;
  } else if (!rawInboxLaunch) {
    env.RAFT_INBOX_ITEMS_LAUNCH_AT = await readOrCreateInboxItemsLaunchAt(config.inboxItemsLaunchAtFile);
  }
  delete env.SLOCK_PROVIDER_CREDENTIAL_KEY_PREVIOUS;
  env.UPLOADS_LOCAL = "true";
  env.UPLOADS_DIR = config.uploadsDir;
  env.STRIPE_BILLING_ENABLED = "false";
  env.SLOCK_DRAIN_DETECTOR_DISABLED = "1";
  env.SLOCK_DAEMON_TRACE_UPLOAD_DISABLED = "1";
  env.RAFT_TRACE_SCOPEDB_SINK = "off";
  for (const name of Object.keys(env)) {
    if (/^(S3_|SCOPEDB_|SLACK_BRIDGE_|HANDS_FEEDBACK_|TRANSLATION_|OTLP_RELAY_|VAPID_|APNS_|FCM_)/.test(name)) delete env[name];
  }
  for (const name of [
    "DATABASE_URL_READ_REPLICA", "REDIS_URL", "RISINGWAVE_DATABASE_URL",
    "S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_ATTACHMENTS_BUCKET",
    "CDN_BASE_URL", "PUBLIC_CONTENT_BASE_URL", "RESEND_API_KEY",
    "SLOCK_TRACE_OTLP_ENDPOINT", "SCOPEDB_TRACE_EVENTS_ENDPOINT", "SCOPEDB_TRACE_EVENTS_WRITE_KEY",
    "TRANSLATION_SSM_ENVIRONMENT", "ECS_CONTAINER_METADATA_URI_V4",
  ]) delete env[name];
  return config;
}

import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Mirrors COLD_IDLE_RUNTIME_VERSION_FLOORS in @botiverse/raft-daemon so standalone warns early. */
export const STANDALONE_RUNTIME_VERSION_FLOORS: Readonly<Record<string, string>> = {
  claude: "2.1.220",
};

function parseSemverTuple(raw: string): [number, number, number] | null {
  const match = raw.match(/(\d+)\.(\d+)\.(\d+)/u);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isVersionBelowFloor(actual: string, floor: string): boolean {
  const a = parseSemverTuple(actual);
  const f = parseSemverTuple(floor);
  if (!a || !f) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== f[i]) return a[i] < f[i];
  }
  return false;
}

/**
 * Probe installed runtime CLIs against cold-idle recycle floors and return
 * operator-facing warnings without blocking standalone startup.
 */
export function checkStandaloneRuntimeCliFloors(
  probe: (binary: string) => string | null = (binary) => {
    const res = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 2000 });
    if (res.error || res.status !== 0) return null;
    return `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim() || null;
  },
): string[] {
  const warnings: string[] = [];
  for (const [binary, floor] of Object.entries(STANDALONE_RUNTIME_VERSION_FLOORS)) {
    const raw = probe(binary);
    if (!raw) continue;
    const parsed = parseSemverTuple(raw);
    if (parsed && isVersionBelowFloor(raw, floor)) {
      const found = `${parsed[0]}.${parsed[1]}.${parsed[2]}`;
      warnings.push(
        `Runtime CLI '${binary}' version ${found} is below cold-idle recycle floor ${floor}; upgrade '${binary}' so RFC 070 cold-idle recycling can activate.`,
      );
    }
  }
  return warnings;
}

/** Check installation assets without modifying the user's persistent profile. */
export async function validateStandaloneWebDist(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const directory = path.resolve(env.RAFT_STANDALONE_WEB_DIST || fileURLToPath(new URL("../../../web/dist/", import.meta.url)));
  const index = path.join(directory, "index.html");
  try {
    if (!(await stat(index)).isFile()) throw new Error("index.html is not a regular file");
    await access(index, constants.R_OK);
  } catch (cause) {
    throw new Error(
      `Standalone web assets are missing or unreadable at ${index}. Run pnpm standalone:build, or set RAFT_STANDALONE_WEB_DIST to a built web directory.`,
      { cause },
    );
  }
  return directory;
}

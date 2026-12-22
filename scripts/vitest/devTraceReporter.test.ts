import { describe, expect, it } from "vitest";
import { devTracePlugin, errorKindOf, relativeArgv, runResultOf } from "./devTraceReporter";

describe("devTraceReporter without private scripts/devtrace", () => {
  it("loads cleanly and does not throw in configureVitest", () => {
    const plugin = devTracePlugin("@botiverse/raft");
    const config = { reporters: [] as unknown[], watch: false };
    expect(() => plugin.configureVitest({ vitest: { config } })).not.toThrow();
    expect(plugin.name).toBe("raft-dev-trace");
  });

  it("classifies error kinds and run results", () => {
    expect(errorKindOf({ message: "Test timed out in 5000ms" })).toBe("timeout");
    expect(errorKindOf({ message: "Worker exited unexpectedly" })).toBe("worker_exit");
    expect(errorKindOf({ name: "AssertionError", message: "boom" })).toBe("assertion");
    expect(errorKindOf({ message: "unexpected" })).toBe("exception");

    expect(runResultOf("passed", 0)).toBe("pass");
    expect(runResultOf("passed", 1)).toBe("fail");
    expect(runResultOf("failed", 0)).toBe("fail");
    expect(runResultOf("interrupted", 0)).toBe("interrupted");
  });

  it("relativizes worktree paths and bounds argv length", () => {
    const rel = relativeArgv(["run", "/repo/packages/cli/src/index.test.ts", "/repo"], "/repo");
    expect(rel).toBe("run packages/cli/src/index.test.ts .");

    const huge = "a".repeat(2000);
    expect(relativeArgv([huge], "/repo").length).toBeLessThanOrEqual(1024);
  });
});

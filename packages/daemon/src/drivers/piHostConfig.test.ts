import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { hydratePiHostStoredModels, readPiHostEnv, resolvePiAgentDir, piHostDefaultModel } from "./piHostConfig";

test("Pi loads native dotenv values without executing shell or replacing explicit environment", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "raft-pi-host-"));
  try {
    writeFileSync(path.join(root, ".env"), 'export LLM_MODEL="local-model"\nLLM_API_KEY=fixture\nLLM_BASE_URL=https://example.test/v1\nCOMMAND=$(touch should-not-exist)\n');
    const env = readPiHostEnv({ LLM_API_KEY: "explicit" }, root);
    assert.equal(env.LLM_MODEL, "local-model");
    assert.equal(env.LLM_API_KEY, undefined);
    assert.equal(env.COMMAND, "$(touch should-not-exist)");
    assert.deepEqual(readPiHostEnv({}, path.join(root, "absent")), {});
    assert.throws(() => readPiHostEnv({ PI_ENV_FILE: path.join(root, "missing") }), /Pi host environment file/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Pi explicit model and native settings precede unambiguous wrapper model default", () => {
  const defaults = { getDefaultProvider: () => undefined, getDefaultModel: () => undefined };
  const models = [{ provider: "local", id: "host" }];
  assert.equal(piHostDefaultModel("default", { LLM_MODEL: "host" }, defaults, models), "local/host");
  assert.equal(piHostDefaultModel("chosen/model", { LLM_MODEL: "host" }, defaults, models), "chosen/model");
  assert.equal(piHostDefaultModel("default", { LLM_MODEL: "host" }, { ...defaults, getDefaultModel: () => "saved" }, models), "default");
  assert.equal(piHostDefaultModel("default", { LLM_MODEL: "host" }, defaults, [...models, { provider: "other", id: "host" }]), "default");
  assert.equal(resolvePiAgentDir({ PI_CODING_AGENT_DIR: "~/native-pi" }, "/unused"), path.join(os.homedir(), "native-pi"));
});

test("Pi hydrates models-store.json providers unknown to the bundled SDK and respects models.json baseUrl override", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "raft-pi-store-"));
  try {
    writeFileSync(path.join(root, "auth.json"), JSON.stringify({
      "future-plan-cn": { type: "api_key", key: "test-secret-key" },
    }));
    writeFileSync(path.join(root, "models.json"), JSON.stringify({
      providers: {
        "future-plan-cn": {
          baseUrl: "https://override.example.test/v1",
        },
      },
    }));
    writeFileSync(path.join(root, "models-store.json"), JSON.stringify({
      "future-plan-cn": {
        models: [
          {
            id: "future-max",
            name: "Future Max",
            api: "openai-completions",
            provider: "future-plan-cn",
            baseUrl: "https://default.example.test/v1",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 16384,
            type: "chat",
          },
        ],
      },
    }));

    const modelRuntime = await ModelRuntime.create({
      authPath: path.join(root, "auth.json"),
      modelsPath: path.join(root, "models.json"),
      allowModelNetwork: false,
    });
    assert.equal(
      new ModelRegistry(modelRuntime).getAvailable().filter((model) => model.provider === "future-plan-cn").length,
      0,
    );

    const hydrated = await hydratePiHostStoredModels(modelRuntime, root);
    assert.deepEqual(hydrated, ["future-plan-cn"]);

    const registry = new ModelRegistry(modelRuntime);
    const available = registry.getAvailable().filter((model) => model.provider === "future-plan-cn");
    assert.equal(available.length, 1);
    assert.equal(available[0].provider, "future-plan-cn");
    assert.equal(available[0].id, "future-max");
    assert.equal(available[0].baseUrl, "https://override.example.test/v1");

    const auth = await registry.getApiKeyAndHeaders(available[0]);
    assert.equal(auth.ok, true);
    if (auth.ok) {
      assert.equal(auth.apiKey, "test-secret-key");
    }

    // Second call skips providers already populated in the runtime.
    assert.deepEqual(await hydratePiHostStoredModels(modelRuntime, root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

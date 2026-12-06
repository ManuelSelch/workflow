import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { bindChildExtensions, childLoaderOptions, extensionErrorText } from "../src/child-resources.ts";

/**
 * A scratch agent directory whose extension registers a provider and a tool —
 * the shape of the extension a parent session runs on. The child that cannot
 * load it answers "No API key found for <provider>" on a model the parent uses.
 */
function agentDirWithExtension(): { agentDir: string; cwd: string } {
  const agentDir = mkdtempSync(join(tmpdir(), "workflow-agent-"));
  const cwd = mkdtempSync(join(tmpdir(), "workflow-cwd-"));
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(
    join(agentDir, "extensions", "account-router.ts"),
    `export default function (pi) {
  pi.registerProvider("workflow-probe-account", { api: "openai-completions", baseUrl: "https://example.test", apiKey: "probe" });
  pi.registerTool({ name: "workflow_probe_tool", description: "probe", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });
}
`,
  );
  return { agentDir, cwd };
}

test("a child session loads the extensions its parent has", async () => {
  const { agentDir, cwd } = agentDirWithExtension();
  try {
    const loader = new DefaultResourceLoader(childLoaderOptions({ cwd, agentDir, appendSystemPrompt: [] }));
    await loader.reload();

    const loaded = loader.getExtensions();
    assert.deepEqual(loaded.errors, [], "no extension failed to load");
    const probe = loaded.extensions.find((extension) => extension.path.includes("account-router"));
    assert.ok(probe, "the parent's extension is loaded for the child, not skipped");
    // The factory ran, so a provider registration inside it reached the child.
    assert.ok(probe.tools.has("workflow_probe_tool"));
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

/**
 * An extension that decides at load time there is another instance in the
 * process and defers its provider to `session_start` — pi-claude-bridge's
 * second-instance path, and the reason loading extensions is not enough.
 */
function agentDirWithDeferredProvider(): { agentDir: string; cwd: string } {
  const agentDir = mkdtempSync(join(tmpdir(), "workflow-agent-"));
  const cwd = mkdtempSync(join(tmpdir(), "workflow-cwd-"));
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(
    join(agentDir, "extensions", "deferred.ts"),
    `export default function (pi) {
  pi.on("session_start", () => {
    pi.registerProvider("workflow-deferred-account", { api: "openai-completions", baseUrl: "https://example.test", apiKey: "probe", models: [{ id: "probe-model", type: "chat" }] });
  });
}
`,
  );
  return { agentDir, cwd };
}

test("binding the child's extensions lets a session_start registration land", async () => {
  const { agentDir, cwd } = agentDirWithDeferredProvider();
  try {
    const loader = new DefaultResourceLoader(childLoaderOptions({ cwd, agentDir, appendSystemPrompt: [] }));
    await loader.reload();
    const created = await createAgentSession({
      sessionManager: SessionManager.inMemory(cwd),
      resourceLoader: loader,
    });
    try {
      const model = () => created.session.modelRuntime.getModel("workflow-deferred-account", "probe-model");
      assert.equal(model(), undefined, "a session_start registration is not there from loading alone");
      await bindChildExtensions(created.session);
      assert.ok(model(), "binding emits session_start, so the extension's provider reaches the child");
    } finally {
      created.session.dispose();
    }
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("an extension error reads as the extension, the event and the reason", () => {
  // The shape SessionSession emits: pi's ExtensionError, which String() turned
  // into "[object Object]" in every warning a fan-out produced.
  const error = {
    extensionPath: "/agent/extensions/context-badge/index.ts",
    event: "session_start",
    error: "Theme not initialized. Call initTheme() first.",
    stack: "Error: Theme not initialized. Call initTheme() first.",
  };

  assert.equal(
    extensionErrorText(error),
    "/agent/extensions/context-badge/index.ts (session_start): Theme not initialized. Call initTheme() first.",
  );
});

test("a plain Error, a bare string and an object with only a message still read as themselves", () => {
  assert.equal(extensionErrorText(new Error("boom")), "boom");
  assert.equal(extensionErrorText("boom"), "boom");
  assert.equal(extensionErrorText({ message: "boom" }), "boom");
  assert.equal(extensionErrorText({}), "{}", "an unreadable object is shown as it is, not as [object Object]");
});

test("a child skips parent prompt templates and themes but keeps its own instructions", () => {
  const options = childLoaderOptions({
    cwd: "/repo",
    agentDir: "/agent",
    systemPrompt: "parent system prompt",
    appendSystemPrompt: ["You are one step of a scripted workflow."],
  });

  assert.equal(options.noExtensions, false, "extensions load: the child inherits the parent's providers and auth");
  assert.equal(options.noPromptTemplates, true);
  assert.equal(options.noThemes, true);
  assert.equal(options.cwd, "/repo");
  assert.equal(options.agentDir, "/agent");
  assert.equal(options.systemPrompt, "parent system prompt");
  assert.deepEqual(options.appendSystemPrompt, ["You are one step of a scripted workflow."]);
});

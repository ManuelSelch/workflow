import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import workflow from "../extensions/workflow.ts";

async function harness(model: ExtensionContext["model"] = undefined) {
  const cwd = mkdtempSync(join(tmpdir(), "agent-run-"));
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, Function>();
  const entries: unknown[] = [];
  const deliveries: unknown[] = [];
  const updates: unknown[] = [];
  const ctx = {
    cwd, hasUI: false, model: model ?? null,
    sessionManager: { getBranch: () => entries },
    isProjectTrusted: () => false,
  } as unknown as ExtensionContext;
  workflow({
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerCommand: () => {},
    on: (event: string, handler: Function) => handlers.set(event, handler),
    getThinkingLevel: () => "off",
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    sendMessage: (message: unknown) => deliveries.push(message),
  } as unknown as ExtensionAPI);
  await handlers.get("session_start")!({}, ctx);
  return {
    cwd, entries, deliveries, updates,
    call: (name: string, params: Record<string, unknown>, signal?: AbortSignal) =>
      tools.get(name)!.execute("test", params, signal, (update) => updates.push(update.details), ctx),
    reload: () => handlers.get("session_start")!({}, ctx),
    shutdown: async () => {
      await handlers.get("session_shutdown")!({}, ctx);
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

test("agent_run uses the shared engine and exposes child failure rather than a successful null", async () => {
  const app = await harness();
  try {
    const result = await app.call("agent_run", { prompt: "Review this repository", agent: "reviewer", budget: "500k", label: "review" });
    const data = JSON.parse((result.content[0] as { text: string }).text);

    assert.equal(data.status, "error");
    assert.equal(data.error, "No model available");
    assert.equal(data.children.length, 1);
    assert.equal(data.children[0].label, "review");
    assert.deepEqual(data.usage, { tokens: 0, cost: 0 });
    assert.equal(app.entries.length, 1);
    assert.ok(app.updates.some((update) => (update as {status: string}).status === "running"));
    assert.ok(app.updates.some((update) => (update as {status: string}).status === "error"));

    await app.reload();
    const stored = await app.call("workflow_status", { runId: data.runId });
    assert.deepEqual(stored.details, result.details);
  } finally { await app.shutdown(); }
});

test("background agent_run returns an ID whose terminal result can be collected", async () => {
  const app = await harness();
  try {
    const started = await app.call("agent_run", { prompt: "Inspect files", background: true });
    const { runId } = started.details as { runId: string };
    assert.match(runId, /^w\d+$/);

    const result = await app.call("workflow_status", { runId, wait: 2 });
    assert.equal((result.details as { status: string }).status, "error");
    assert.match((result.content[0] as { text: string }).text, /No model available/);
    assert.equal(app.deliveries.length, 1);
  } finally { await app.shutdown(); }
});

test("independent agent_run calls can be batched and retain distinct stored outcomes", async () => {
  const app = await harness();
  try {
    const results = await Promise.all([
      app.call("agent_run", { prompt: "Review A" }),
      app.call("agent_run", { prompt: "Review B" }),
    ]);
    assert.equal(new Set(results.map((result) => (result.details as { runId: string }).runId)).size, 2);
    assert.equal(app.entries.length, 2);
  } finally { await app.shutdown(); }
});

test("a real child returns its report and usage through the same engine", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "agent-run-provider-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  mkdirSync(join(agentDir, "extensions"));
  writeFileSync(join(agentDir, "extensions", "fixture.ts"), `
export default function(pi) {
  pi.registerProvider("agent-run-fixture", {
    api: "openai-completions", apiKey: "fixture", baseUrl: "https://unused.invalid",
    streamSimple(model, context) {
      const mutate = context.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("MUTATE"));
      const hasResult = context.messages.some(m => m.role === "toolResult");
      const call = mutate && !hasResult;
      const message = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: call ? [{type: "toolCall", id: "write-1", name: "write", arguments: {path: "child-output.txt", content: "isolated"}}]
          : [{type: "text", text: "Review complete"}], stopReason: call ? "toolUse" : "stop", timestamp: 0,
        usage: {input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
          cost: {input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03}}
      };
      return { result: async () => message,
        async *[Symbol.asyncIterator]() { yield {type: "done", reason: message.stopReason, message}; } };
    }
  });
}`);
  const model = {
    provider: "agent-run-fixture", id: "fixture", name: "Fixture", api: "openai-completions",
    baseUrl: "https://unused.invalid", reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000,
  } as ExtensionContext["model"];
  const app = await harness(model);
  try {
    const result = await app.call("agent_run", { prompt: "Review this repository", agent: "reviewer" });
    const data = result.details as { status: string; result: string; usage: {tokens: number; cost: number} };

    assert.equal(data.status, "done", JSON.stringify(result));
    assert.equal(data.result, "Review complete");
    assert.deepEqual(data.usage, { tokens: 15, cost: 0.03 });

    await app.call("agent_run", { prompt: "MUTATE", agent: "reviewer" });
    assert.equal(existsSync(join(app.cwd, "child-output.txt")), false);

    execFileSync("git", ["init", "-q"], { cwd: app.cwd });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init"], { cwd: app.cwd });
    const worker = await app.call("agent_run", { prompt: "MUTATE", agent: "worker" });
    const outcome = worker.details as { status: string; children: Array<{ worktree: string; branch: string }> };
    assert.equal(outcome.status, "done", JSON.stringify(worker));
    const child = outcome.children[0]!;
    assert.notEqual(child.worktree, app.cwd);
    try {
      assert.equal(readFileSync(join(child.worktree, "child-output.txt"), "utf8"), "isolated");
      assert.equal(existsSync(join(app.cwd, "child-output.txt")), false);
    } finally {
      execFileSync("git", ["worktree", "remove", "--force", child.worktree], { cwd: app.cwd });
      execFileSync("git", ["branch", "-D", child.branch], { cwd: app.cwd });
    }
  } finally {
    await app.shutdown();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("invalid requests spend nothing, and foreground cancellation keeps its own verdict", async () => {
  const app = await harness();
  try {
    await assert.rejects(app.call("agent_run", { prompt: " " }), /non-empty prompt/);
    await assert.rejects(app.call("agent_run", { prompt: "Review", agent: "missing-agent-type" }), /Unknown agent/);
    await assert.rejects(app.call("agent_run", { prompt: "Review", budget: "nonsense" }));
    assert.equal(app.entries.length, 0);

    const stopped = await app.call("agent_run", { prompt: "Review" }, AbortSignal.abort());
    assert.equal((stopped.details as { status: string }).status, "cancelled");
  } finally { await app.shutdown(); }
});

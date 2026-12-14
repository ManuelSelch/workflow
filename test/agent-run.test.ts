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
  const notices: string[] = [];
  let idle = false;
  let trusted = false;
  const ui = {
    notify: (message: string) => notices.push(message),
    setWidget: () => {},
    confirm: async () => false,
    select: async () => undefined,
  };
  const ctx = {
    cwd, hasUI: false, model: model ?? null, ui,
    sessionManager: { getBranch: () => entries },
    isProjectTrusted: () => trusted,
    isIdle: () => idle,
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
    cwd, entries, deliveries, updates, notices,
    trustProject: () => { trusted = true; },
    setIdle: (value: boolean) => { idle = value; },
    setUi: (value: boolean) => { (ctx as { hasUI: boolean }).hasUI = value; },
    finishBackground: async (runId: string) => {
      const finished = () => entries.some((entry) => {
        const record = entry as { data?: { runId: string; status: string } };
        return record.data?.runId === runId && record.data.status !== "running";
      });
      const deadline = Date.now() + 2000;
      while (!finished() && Date.now() < deadline)
        await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(finished(), `Background run ${runId} did not finish`);
      // Let the completion callback run too, not only the journal append.
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    boundary: async (name: "turn_end" | "agent_before_settle", priorEntries: unknown[] = [], outcome = "completed") => {
      const result = await handlers.get(name)?.({ entries: priorEntries, context: { canContinue: true }, outcome }, ctx);
      for (const entry of result?.entries ?? []) {
        if (entry.type === "custom_message" && entry.customType === "pify-background-result")
          deliveries.push(entry);
      }
      return result;
    },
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
  app.setUi(true);
  try {
    const started = await app.call("agent_run", { prompt: "Inspect files", background: true });
    const { runId } = started.details as { runId: string };
    assert.match(runId, /^w\d+$/);

    const result = await app.call("workflow_status", { runId, wait: 2 });
    assert.equal((result.details as { status: string }).status, "error");
    assert.match((result.content[0] as { text: string }).text, /No model available/);
    await app.finishBackground(runId);
    await app.boundary("turn_end");
    assert.equal(app.deliveries.length, 0, "collecting the terminal result consumes automatic delivery");
  } finally { await app.shutdown(); }
});

test("inline workflow titles identify background notices, deliveries, and reloaded results", async () => {
  const app = await harness();
  app.setUi(true);
  try {
    const started = await app.call("workflow", { script: "return 42", title: " Review the API ", background: true });
    const { runId } = started.details as { runId: string };
    await app.finishBackground(runId);
    await app.boundary("turn_end");

    assert.match(runId, /^w\d+$/);
    assert.ok(app.notices.includes(`Review the API finished (${runId})`));
    assert.match((app.deliveries[0] as { content: string }).content, /^## Background workflow result: Review the API \(w\d+\)/);

    await app.reload();
    const result = await app.call("workflow_status", { runId });
    assert.match((result.content[0] as { text: string }).text, /^\[Review the API \(w\d+\)\] done/);
  } finally { await app.shutdown(); }
});

test("saved workflow names identify completion notices without an explicit title", async () => {
  const app = await harness();
  app.trustProject();
  app.setUi(true);
  const dir = join(app.cwd, ".pi", "workflows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "check-links.js"), "throw new Error('Links failed')");
  const previous = process.env.PIFY_TRUST_PROJECT;
  process.env.PIFY_TRUST_PROJECT = "1";
  try {
    const started = await app.call("workflow", { name: "check-links", background: true });
    const { runId } = started.details as { runId: string };
    await app.finishBackground(runId);

    assert.ok(app.notices.includes(`check-links failed (${runId})`));
  } finally {
    if (previous === undefined) delete process.env.PIFY_TRUST_PROJECT;
    else process.env.PIFY_TRUST_PROJECT = previous;
    await app.shutdown();
  }
});

for (const tool of ["agent_run", "workflow"]) {
  const request = tool === "agent_run" ? { prompt: "Inspect files" } : { script: "return 42" };

  test(`${tool}: completed results collected before delivery never trigger a redundant turn`, async () => {
    const app = await harness();
    app.setUi(true);
    try {
      const started = await app.call(tool, { ...request, background: true });
      const { runId } = started.details as { runId: string };
      await app.finishBackground(runId);
      assert.equal(app.deliveries.length, 0, "busy-parent results stay extension-owned, not host-queued");

      const result = await app.call("workflow_status", { runId });
      const again = await app.call("workflow_status", { runId });
      assert.deepEqual(again, result, "explicit retrieval remains repeatable");
      assert.equal(await app.boundary("turn_end"), undefined);
      assert.equal(await app.boundary("agent_before_settle"), undefined);
      assert.equal(app.deliveries.length, 0);
    } finally { await app.shutdown(); }
  });

  for (const boundary of ["turn_end", "agent_before_settle"] as const) {
    test(`${tool}: uncollected completion is delivered once at ${boundary}`, async () => {
      const app = await harness();
      app.setUi(true);
      try {
        const started = await app.call(tool, { ...request, background: true });
        const { runId } = started.details as { runId: string };
        await app.finishBackground(runId);
        assert.equal(app.deliveries.length, 0);
        const priorEntry = { type: "custom", customType: "another-extension", data: 1 };

        const result = await app.boundary(boundary, [priorEntry]);
        assert.equal(result?.continue, true, "request one continuation containing the new report");
        assert.equal(result?.entries[0], priorEntry, "preserve other extensions' boundary entries");
        assert.equal(app.deliveries.length, 1);
        assert.equal((app.deliveries[0] as { details: { runId: string } }).details.runId, runId);

        await app.call("workflow_status", { runId });
        assert.equal(await app.boundary("turn_end"), undefined);
        assert.equal(await app.boundary("agent_before_settle"), undefined);
        assert.equal(app.deliveries.length, 1);
      } finally { await app.shutdown(); }
    });
  }

  test(`${tool}: headless idle completion still automatically starts a turn`, async () => {
    const app = await harness();
    app.setIdle(true);
    try {
      const started = await app.call(tool, { ...request, background: true });
      const { runId } = started.details as { runId: string };
      await app.finishBackground(runId);

      assert.equal(app.deliveries.length, 1);
      assert.equal(await app.boundary("agent_before_settle"), undefined);
      await app.call("workflow_status", { runId });
      assert.equal(app.deliveries.length, 1);
    } finally { await app.shutdown(); }
  });
}

for (const idle of [false, true]) {
  test(`background workflow delivers readable Markdown without transport framing (idle=${idle})`, async () => {
    const app = await harness();
    app.setUi(true);
    app.setIdle(idle);
    try {
      const report = "## Review\n\n- **P1:** Fix `child.send()`.\n- [Source](src/worker.ts:7)\n\n```ts\nconst path = '\\\\new';\n```";
      const started = await app.call("workflow", { script: "return args.report", args: { report }, background: true });
      const { runId } = started.details as { runId: string };
      await app.finishBackground(runId);

      await app.boundary("turn_end");

      assert.equal(app.deliveries.length, 1);
      const delivered = app.deliveries[0] as { content: string; details: { runId: string } };
      assert.ok(delivered.content.includes(report), "Markdown and literal code escapes remain intact");
      assert.doesNotMatch(delivered.content, /<\/?workflow_result\b/);
      assert.equal(delivered.details.runId, runId);
    } finally { await app.shutdown(); }
  });

  test(`background agent failure is readable without its JSON envelope (idle=${idle})`, async () => {
    const app = await harness();
    app.setUi(true);
    app.setIdle(idle);
    try {
      const started = await app.call("agent_run", { prompt: "Inspect files", background: true });
      const { runId } = started.details as { runId: string };
      await app.finishBackground(runId);

      await app.boundary("turn_end");

      assert.equal(app.deliveries.length, 1);
      const delivered = app.deliveries[0] as { content: string; details: { status: string } };
      assert.match(delivered.content, /No model available/);
      assert.doesNotMatch(delivered.content, /<\/?agent_run_result\b|"runId":|"children":|"usage":/);
      assert.equal(delivered.details.status, "error");
    } finally { await app.shutdown(); }
  });
}

test("progress polling leaves automatic delivery intact and consumption is per run", async () => {
  const app = await harness();
  app.setUi(true);
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => { finish = resolve; });
  try {
    const started = await app.call("workflow", { script: "await args.ready; return 42", args: { ready }, background: true });
    const { runId } = started.details as { runId: string };

    const pending = await app.call("workflow_status", { runId });
    assert.equal((pending.details as { status: string }).status, "running");
    const other = await app.call("agent_run", { prompt: "Inspect", background: true });
    const otherId = (other.details as { runId: string }).runId;
    await app.call("workflow_status", { runId: otherId, wait: 2 });
    finish();
    await app.finishBackground(runId);
    await app.finishBackground(otherId);
    await app.boundary("turn_end");

    assert.equal(app.deliveries.length, 1);
    assert.equal((app.deliveries[0] as { details: { runId: string } }).details.runId, runId);
  } finally { finish(); await app.shutdown(); }
});

test("aborted boundaries do not restart the parent and shutdown discards pending delivery", async () => {
  const app = await harness();
  app.setUi(true);
  try {
    const started = await app.call("workflow", { script: "return 42", background: true });
    await app.finishBackground((started.details as { runId: string }).runId);

    assert.equal(await app.boundary("agent_before_settle", [], "aborted"), undefined);
    assert.equal(app.deliveries.length, 0);
    await app.shutdown();
    assert.equal(await app.boundary("turn_end"), undefined);
    assert.equal(app.deliveries.length, 0);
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
  const markdownReport = "## Review complete\n\n- **P1:** Fix IPC.\n- [Source](src/worker.ts:7)\n\n```ts\nconst path = '\\\\new';\n```";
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
          : [{type: "text", text: context.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("MARKDOWN"))
              ? ${JSON.stringify(markdownReport)}
              : "Review complete"}], stopReason: call ? "toolUse" : "stop", timestamp: 0,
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

    app.setUi(true);
    const started = await app.call("agent_run", { prompt: "MARKDOWN review", agent: "reviewer", background: true });
    await app.finishBackground((started.details as { runId: string }).runId);

    await app.boundary("turn_end");

    assert.equal(app.deliveries.length, 1);
    const delivered = app.deliveries[0] as { content: string };
    assert.ok(delivered.content.includes(markdownReport));
    assert.doesNotMatch(delivered.content, /<\/?agent_run_result\b|"runId":|"children":|"usage":/);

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

test("a child stopped by its turn cap reports the limit, not a provider abort", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "agent-run-limit-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  mkdirSync(join(agentDir, "extensions"));
  mkdirSync(join(agentDir, "agents"));
  writeFileSync(join(agentDir, "extensions", "looper.ts"), `
export default function(pi) {
  pi.registerProvider("agent-run-looper", {
    api: "openai-completions", apiKey: "fixture", baseUrl: "https://unused.invalid",
    streamSimple(model, context) {
      const message = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [{type: "toolCall", id: "ls-1", name: "ls", arguments: {path: "."}}],
        stopReason: "toolUse", timestamp: 0,
        usage: {input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}
      };
      return { result: async () => message,
        async *[Symbol.asyncIterator]() { yield {type: "done", reason: message.stopReason, message}; } };
    }
  });
}`);
  writeFileSync(join(agentDir, "agents", "looper.md"), "---\ndescription: loops until its turn cap\ntools: read, grep, find, ls\nmax_turns: 3\n---\nKeep calling ls.\n");
  const model = {
    provider: "agent-run-looper", id: "fixture", name: "Fixture", api: "openai-completions",
    baseUrl: "https://unused.invalid", reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000,
  } as ExtensionContext["model"];
  const app = await harness(model);
  try {
    const result = await app.call("agent_run", { prompt: "loop", agent: "looper" });
    const data = result.details as { status: string; error: string | null; children: Array<{ status: string; error?: string; turns: number }> };

    assert.equal(data.children[0]?.status, "aborted", JSON.stringify(result));
    assert.equal(data.children[0]?.error, "hit the 3-turn limit; partial answer kept");
    assert.equal(data.error, "hit the 3-turn limit; partial answer kept");
    assert.doesNotMatch(data.error ?? "", /provider error|This operation was aborted/);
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

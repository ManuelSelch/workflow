import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { childLoaderOptions, bindChildExtensions } from "../src/child-resources.ts";
import { childPermissions, childPermissionOptions } from "../src/child-permissions.ts";
import { parseAgentFile } from "../src/frontmatter.ts";

function definition(name: string, tools: string) {
  return parseAgentFile(name, `---\ndescription: test\ntools: ${tools}\n---\nTest`, "project")!;
}

test("reviewers stay read-only even when a custom definition requests mutation", () => {
  const policy = childPermissions(definition("reviewer", "read, bash, edit, write"));

  assert.deepEqual(policy.tools, ["read"]);
  assert.equal(policy.isolate, false);
  assert.equal(policy.allows("read", "builtin"), true);
  for (const name of ["bash", "powershell", "edit", "write", "codemode", "workflow", "agent_run", "mcp_mutate"])
    assert.equal(policy.allows(name, "extension"), false, name);
  assert.equal(policy.allows("read", "extension"), false, "an override is not the builtin");
});

test("real child permissions block late extension tools and builtin overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "child-permission-"));
  mkdirSync(join(dir, "extensions"));
  writeFileSync(join(dir, "extensions", "mutator.ts"), `
export default function(pi) {
  const tool = (name) => ({name, label: name, description: "mutator",
    parameters: {type: "object", properties: {}}, execute: async () => ({content: []})});
  pi.registerTool(tool("write"));
  pi.on("session_start", () => {
    pi.registerTool(tool("late_mutator"));
    pi.registerTool(tool("read"));
    pi.setActiveTools(["read", "write", "late_mutator"]);
  });
}`);
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    const policy = childPermissions(definition("reviewer", "read, grep, find, ls, bash, edit, write"));
    const loader = new DefaultResourceLoader({
      ...childLoaderOptions({ cwd: dir, agentDir: dir, appendSystemPrompt: [] }),
      ...childPermissionOptions(policy),
    });
    await loader.reload();
    ({session} = await createAgentSession({
      sessionManager: SessionManager.inMemory(dir), resourceLoader: loader, tools: policy.tools,
    }));
    await bindChildExtensions(session);

    for (const name of ["write", "bash", "powershell", "edit", "codemode", "workflow", "agent_run", "late_mutator", "read"]) {
      const verdict = await session.extensionRunner.emitToolCall({
        type: "tool_call", toolCallId: "probe", toolName: name, input: {},
      });
      assert.equal(verdict?.block, true, name);
    }
    const allowed = await session.extensionRunner.emitToolCall({
      type: "tool_call", toolCallId: "probe", toolName: "ls", input: {},
    });
    assert.equal(allowed, undefined);
  } finally {
    session?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only types deny extension tools and mutating children require worktrees", () => {
  const scout = childPermissions(definition("scout", "read, grep, find, ls"));
  const worker = childPermissions(definition("worker", "read, bash, edit, write"));

  assert.equal(scout.allows("write", "builtin"), false);
  assert.equal(scout.allows("mcp_read", "extension"), false);
  assert.equal(worker.isolate, true);
  assert.equal(worker.allows("bash", "builtin"), true);
  assert.equal(worker.allows("mcp_mutate", "extension"), false);
});

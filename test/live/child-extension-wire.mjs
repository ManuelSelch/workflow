/**
 * Does a child agent run on a model only an extension provides?
 *
 * A child session used to start with `noExtensions` and never bound what it
 * loaded, so it discovered the same model table but none of the registrations
 * behind it: a model an extension registers (`pi-claude-bridge`'s
 * `claude-bridge`) answered in the parent and failed in the child with "No API
 * key found for claude-bridge". This checks the fix in a real pi run, where it
 * has to be true: the child's answer comes back through the workflow.
 *
 * Point WORKFLOW_EXTENSION at the unmodified extension to watch it fail.
 *
 *   node test/live/child-extension-wire.mjs
 *
 * Env: PI_LIVE_EXT_PROVIDER, PI_LIVE_EXT_MODEL, PI_BRIDGE_EXTENSION, WORKFLOW_EXTENSION.
 *
 * `--no-session`: a live run in a throwaway repository must not leave a session
 * behind, or every run turns that temp directory into a project in the session
 * list (pi-chat shows them).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROVIDER = process.env.PI_LIVE_EXT_PROVIDER ?? "claude-bridge";
const MODEL = process.env.PI_LIVE_EXT_MODEL ?? "claude-haiku-4-5";
const BRIDGE =
  process.env.PI_BRIDGE_EXTENSION ?? join(homedir(), ".pi", "agent", "npm", "node_modules", "pi-claude-bridge", "src", "index.ts");
const WORKFLOW_EXTENSION = process.env.WORKFLOW_EXTENSION ?? join(PKG, "extensions", "workflow.ts");
const NL = String.fromCharCode(10);
const SENTINEL = "CHILD-SAID-OK";

const repo = mkdtempSync(join(tmpdir(), "pify-child-repo-"));
// macOS reports /var/... where the bridge records /private/var/...: keep both.
const repoPaths = new Set([repo, realpathSync(repo)]);

// The child's answer comes back into the script, and the model echoes it, so
// the sentinel in stdout is proof the child ran on the extension's model.
const WORKFLOW_SOURCE = [
  `const answer = await agent('Reply with exactly ${SENTINEL} and stop.', { agent: 'scout', label: 'probe' });`,
  "return { answer };",
].join(NL);

try {
  writeFileSync(join(repo, "README.md"), "# demo" + NL);
  mkdirSync(join(repo, ".pi", "workflows"), { recursive: true });
  writeFileSync(join(repo, ".pi", "workflows", "childcheck.js"), WORKFLOW_SOURCE);

  const run = spawnSync(
    "pi",
    [
      "--provider", PROVIDER,
      "--model", MODEL,
      "--no-session",
      "--no-extensions",
      "-e", WORKFLOW_EXTENSION,
      // The parent needs the provider extension too: the session model it runs
      // on is the one that extension registers.
      "-e", BRIDGE,
      "-p",
      '"Call the workflow tool once with name=\'childcheck\' and no other arguments. Then reply with the answer it returned, verbatim. If it failed or returned null, repeat the error text verbatim instead."',
    ],
    {
      cwd: repo,
      encoding: "utf8",
      timeout: 300_000,
      shell: true,
      windowsHide: true,
      env: { ...process.env, PIFY_TRUST_PROJECT: "1" },
    },
  );

  const stdout = run.stdout ?? "";
  let passed = 0;
  let failed = 0;
  const check = (name, ok, detail = "") => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
    ok ? passed++ : failed++;
  };

  check("the child's answer came back through the workflow", stdout.includes(SENTINEL));
  check("no child died on a missing credential", !stdout.includes("No API key found"));
  if (!stdout.includes(SENTINEL)) console.log(stdout, run.stderr ?? "");

  console.log(`${NL}${passed}/${passed + failed} passed`);
  process.exitCode = failed === 0 ? 0 : 1;
} finally {
  rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  removeBridgeSessions(repoPaths);
}

/**
 * The bridge keeps its own per-cwd session files for resume. They do not make a
 * project in the session list, but a throwaway repository should leave nothing
 * behind: drop the ones that name this run's own directory. Anything unreadable
 * is left alone — this is cleanup, not bookkeeping.
 */
function removeBridgeSessions(ownPaths) {
  const dir = join(homedir(), ".pi", "agent", "claude-bridge", "sessions");
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      if (ownPaths.has(JSON.parse(readFileSync(path, "utf8")).cwd)) unlinkSync(path);
    } catch {
      // Unreadable or already gone.
    }
  }
}

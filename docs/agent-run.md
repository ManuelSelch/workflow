# Single-agent execution

- `agent_run` requires a self-contained `prompt`; the child does not receive the parent conversation.
- Optional parameters: `agent` (default `scout`), `label`, `budget` (token ceiling or `"off"`), `background` (default false), `isolation` (`"worktree"`). Types come from the shared builtin/global/project agent catalog. Unknown types fail before execution.
- One delegated review needs only `agent_run({prompt: "Review src/auth for security defects.", agent: "reviewer"})`. Independent tasks use existing batching; dependencies, branching, retries and synthesis use `workflow`.

## Results and lifecycle

- JSON results include `runId`, `status` (`running`, `done`, `error`, `cancelled`), `result`, `error`, token/cost `usage`, and `children`. Child failures produce `error`, never a successful bare null. Invalid requests are tool errors.
- `background: true` returns a run ID immediately. `workflow_status({runId, wait: 120})` retrieves progress or the terminal result; interactive sessions also receive automatic delivery. Background work needs a session that stays alive.
- Automatic deliveries contain Markdown reports with readable status and failure details, not XML wrappers or the agent-result JSON envelope. Newlines, links and code blocks stay intact; structured retrieval is unchanged. Reports remain explicitly marked as model output, not user instructions or approval.
- A completed result is delivered at most once. While the parent is busy it stays extension-owned and collectable, so `workflow_status` can consume it and nothing is delivered afterwards; an unconsumed result is delivered at the next turn or settlement boundary. Retrieval itself stays repeatable, and only the unsolicited repeat is suppressed.
- Foreground cancellation follows the tool signal; `/workflows stop <runId>` stops background work. Session shutdown stops both. Finished records survive reload in the session journal.
- Both tools share the same run registry, child runner, semaphore (four children), cancellation tree, progress updates/widget, token budget, usage tally, result storage and worktree cleanup. `agent_run` supplies a fixed one-call script to this engine, not another orchestrator.
- A stop the suite caused keeps its cause. A child cut off at its `max_turns` cap is `aborted` with `hit the N-turn limit; partial answer kept` and returns its partial text; one stopped by a run cancel is `aborted` with `stopped with the run`; only an abort nobody here asked for is reported as a provider error. The provider's own abort message is never allowed to replace the recorded reason.
- Budgets stop admission of new calls once exhausted; they do not interrupt a child already running. A foreground run shares the ten-minute workflow deadline.

## Tool permissions and isolation

- Child tools are restricted to the agent definition's builtin allowlist. Extension tools are removed while provider/auth hooks remain loaded. A runtime permission hook also blocks late-registered extension tools and builtin overrides, including indirect delegation and shell escapes through extension tools.
- `reviewer` is always restricted to `read`, `grep`, `find`, `ls`, even when a custom definition requests writes or shell tools. Other read-only types declare only these tools. Shells, `write` and `edit` are not read-only permissions.
- A child with any mutating builtin automatically gets a worktree in both `agent_run` and `workflow`. Creation failure fails the child; there is no fallback to editing the parent's checkout. A Git repository with a commit is required. Explicit isolation can also be requested for read-only children.
- Unchanged worktrees are removed. Worktrees containing edits or commits are retained; child details report their path and branch. Merge is not automatic.
- Worktrees are checkout isolation, not an OS sandbox. Shell-capable children and trusted extension code retain host privileges. The read-only guarantee covers child tool execution, not arbitrary behavior of installed extensions.

## Verification

- [Entry-point tests](../test/agent-run.test.ts): real synthetic-provider success and usage, denied review writes, actual isolated worker writes, failure propagation, batching, cancellation, background collection and reload.
- [Permission tests](../test/child-permissions.test.ts): real child runtime denies shell, edit, write, delegation, extension tools and late builtin overrides.

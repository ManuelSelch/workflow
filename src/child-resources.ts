/**
 * Which resources a child agent session gets from the `DefaultResourceLoader`.
 *
 * Extensions load exactly as they do for the parent session: an extension that
 * registers a provider, its endpoints or its auth is how the parent runs on
 * models the child otherwise cannot reach. With `noExtensions: true` the child
 * discovered the same model table but none of the registrations behind it, so a
 * call on an extension-provided model died with "No API key found for <provider>"
 * while the same model answered in the parent.
 *
 * The loader discovers extensions from disk (the agent directory, and the
 * project's `.pi/extensions` under project trust), so "the parent's extensions"
 * means the same discovery the parent's own loader performed. Prompt templates
 * and themes stay off — a child is prompted by its agent definition and returns
 * a value to the script, not a conversation to look at. The host still owns the
 * child's system prompt: the caller passes what the parent's session appends.
 */

export interface ChildLoaderInput {
  /** The child's working directory: the checkout, or its isolation worktree. */
  cwd: string;
  /** Pi's agent directory, as the parent session resolved it. */
  agentDir: string;
  /** The parent session's custom system prompt, when it replaced one. */
  systemPrompt?: string;
  /** What the caller appends to the child's system prompt, in order. */
  appendSystemPrompt: string[];
}

/**
 * What a child session has to be able to do before its extensions are useful.
 * Structural on purpose: the host's `AgentSession` satisfies it, and a test can
 * hand over anything shaped like it.
 */
export interface BindableSession {
  bindExtensions(bindings: { mode?: "print"; onError?: (error: unknown) => void }): Promise<void>;
}

/**
 * Bind the child's loaded extensions, which emits `session_start` into them.
 *
 * Loading is not enough. An extension that finds another instance of itself in
 * the process defers its provider registration to `session_start` —
 * pi-claude-bridge does exactly that on its second instance — and one that
 * consults the model registry registers its providers there too, as
 * pi-rotator registers its account families. Without this call the child owns a
 * loaded extension whose provider never arrives, and every dispatch on a model
 * it serves fails with "No API key found for <provider>" or "Model not found".
 * Emitting the event is the whole point; a failure to bind is reported, not
 * fatal to the call, because a child without its extensions is still a child.
 */
/**
 * One readable line for whatever a failed extension hands over.
 *
 * pi reports a `session_start` failure as its `ExtensionError` — an object with
 * `extensionPath`, `event`, `error` and `stack`. It is not an `Error`, so
 * `String(error)` printed "[object Object]" for every warning a fan-out raised,
 * naming neither the extension nor the reason. Pure.
 */
export function extensionErrorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const fields = error as Record<string, unknown>;
    const reason = typeof fields.error === "string" ? fields.error : typeof fields.message === "string" ? fields.message : null;
    if (typeof fields.extensionPath === "string")
      return `${fields.extensionPath}${typeof fields.event === "string" ? ` (${fields.event})` : ""}: ${reason ?? "failed"}`;
    if (reason) return reason;
    try {
      return JSON.stringify(error) ?? String(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

export async function bindChildExtensions(session: BindableSession, onError?: (error: unknown) => void): Promise<void> {
  try {
    await session.bindExtensions({ mode: "print", onError });
  } catch (error) {
    onError?.(error);
  }
}

/** Loader options for one child agent session. Pure. */
export function childLoaderOptions(input: ChildLoaderInput) {
  // Extensions, prompt templates and themes are spelled out on purpose: the
  // child decides each one, so changing a default stays a visible change here.
  return {
    cwd: input.cwd,
    agentDir: input.agentDir,
    noExtensions: false,
    noPromptTemplates: true,
    noThemes: true,
    systemPrompt: input.systemPrompt,
    appendSystemPrompt: input.appendSystemPrompt,
  };
}

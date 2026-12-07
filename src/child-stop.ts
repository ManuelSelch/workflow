/**
 * What ended a child's run — and who ended it.
 *
 * A stop this package asks for comes back from the provider as an abort, and
 * where it landed decides how it reads: `stopReason: "aborted"`, or a provider
 * error whose message is "This operation was aborted". The second form used to
 * overwrite the reason already recorded on the call, so a child stopped at its
 * 60-turn limit was reported as `provider error: This operation was aborted` —
 * the symptom instead of the fact, with the partial answer the limit promises
 * to keep dropped as well.
 *
 * The rule: a cause we recorded beats a stop reason we merely infer.
 *
 * Pure: the decision and the words. The extension owns the session and the
 * abort.
 */

export interface StopInput {
  /** The newest assistant message's stop reason, as pi reported it. */
  stopReason: unknown;
  /** Its error message, when it carried one. */
  errorMessage?: string | null;
  /** True when the child produced text. */
  hasText: boolean;
  /** The reason this call stopped its own child, when it did (the turn cap). */
  selfStop?: string | null;
  /** True when a cancel or a refused start already marked the call aborted. */
  markedAborted?: boolean;
  /** Whatever reason the call already carries. */
  recordedError?: string | null;
}

export interface StopVerdict {
  status: "aborted" | "error";
  error: string;
  /** Whether the text the child produced is still worth returning. */
  keepText: boolean;
}

/** The reason this package already recorded, or null when it stopped nothing. */
export function recordedStop(input: Pick<StopInput, "selfStop" | "markedAborted" | "recordedError">): string | null {
  if (!input.selfStop && !input.markedAborted) return null;
  return input.selfStop ?? input.recordedError ?? "stopped with the run";
}

/** A verdict for a stopped child, or null when it simply answered. */
export function classifyStop(input: StopInput): StopVerdict | null {
  const ours = recordedStop(input);
  if (input.stopReason === "aborted") return { status: "aborted", error: ours ?? "stopped with the run", keepText: true };
  if (input.stopReason === "error") {
    if (ours) return { status: "aborted", error: ours, keepText: true };
    return { status: "error", error: providerError(input.errorMessage), keepText: false };
  }
  if (!input.hasText) {
    if (ours) return { status: "aborted", error: ours, keepText: true };
    return { status: "error", error: "the child answered with no text", keepText: false };
  }
  return null;
}

function providerError(message?: string | null): string {
  return `provider error${message ? `: ${String(message).slice(0, 200)}` : ""}`;
}

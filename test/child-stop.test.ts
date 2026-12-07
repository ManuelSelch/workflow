import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyStop, recordedStop } from "../src/child-stop.ts";

test("a turn cap that surfaces as a provider abort keeps the limit as the cause", () => {
  const verdict = classifyStop({
    stopReason: "error",
    errorMessage: "This operation was aborted",
    hasText: true,
    selfStop: "hit the 60-turn limit; partial answer kept",
  });

  assert.equal(verdict?.status, "aborted");
  assert.equal(verdict?.error, "hit the 60-turn limit; partial answer kept");
  assert.equal(verdict?.keepText, true, "the partial answer the limit says was kept is returned");
});

test("a cancel that marked the call aborted is not relabelled a provider error", () => {
  const verdict = classifyStop({
    stopReason: "error",
    errorMessage: "This operation was aborted",
    hasText: false,
    markedAborted: true,
    recordedError: "stopped with the run",
  });

  assert.equal(verdict?.status, "aborted");
  assert.equal(verdict?.error, "stopped with the run");
});

test("a provider failure this package did not cause is still a provider error", () => {
  const verdict = classifyStop({ stopReason: "error", errorMessage: "upstream 500", hasText: false });

  assert.equal(verdict?.status, "error");
  assert.equal(verdict?.error, "provider error: upstream 500");
  assert.equal(verdict?.keepText, false);
});

test("an abort with no reason recorded still says the call was stopped", () => {
  const verdict = classifyStop({ stopReason: "aborted", hasText: true });

  assert.equal(verdict?.status, "aborted");
  assert.equal(verdict?.error, "stopped with the run");
  assert.equal(verdict?.keepText, true);
});

test("an empty answer is its own reason, and a normal answer gets no verdict", () => {
  assert.equal(classifyStop({ stopReason: "stop", hasText: false })?.error, "the child answered with no text");
  assert.equal(classifyStop({ stopReason: "stop", hasText: true }), null);
  assert.equal(classifyStop({ stopReason: "toolUse", hasText: true }), null);
  assert.equal(classifyStop({ stopReason: undefined, hasText: true }), null);
});

test("a provider message is bounded, and only our own stops carry a recorded cause", () => {
  const verdict = classifyStop({ stopReason: "error", errorMessage: "x".repeat(500), hasText: false });

  assert.equal(verdict?.error, `provider error: ${"x".repeat(200)}`);
  assert.equal(recordedStop({ selfStop: null, markedAborted: false }), null);
  assert.equal(recordedStop({ selfStop: "turn limit", recordedError: "other" }), "turn limit");
  assert.equal(recordedStop({ selfStop: null, markedAborted: true }), "stopped with the run");
});

# Changelog

## [Unreleased]

- children load the parent's extensions and bind them, so a provider an extension registers while loading or on session_start reaches a child agent; a failed `session_start` is reported once per run with the extension and the reason instead of `[object Object]` per agent
- a completed background run is delivered at most once: while a busy interactive session is mid-run the result stays extension-owned and collectable, `workflow_status` consumes it, and delivery only happens at the next turn or settlement boundary; a delivered report no longer asks for an acknowledgement of a result that changed nothing
- a stop the suite caused keeps its cause: a child at its turn cap or stopped by a run cancel is `aborted` with that reason and returns its partial text, instead of the provider's `This operation was aborted` overwriting it

## [0.18.0] - 2026-10-14

- verify() is fail-closed, and the claim is fenced as untrusted

## [0.17.0] - 2026-10-14

- builtin child agents report in a compressed, fixed shape

## [0.16.0] - 2026-10-01

- defaultModel for children that pin no model (pify-agents.json)

## [0.15.0] - 2026-10-01

- loopUntilDry, verify, refine and checkpoint as reviewed script globals


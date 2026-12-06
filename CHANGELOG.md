# Changelog

## [Unreleased]

- children load the parent's extensions and bind them, so a provider an extension registers while loading or on session_start reaches a child agent; a failed `session_start` is reported once per run with the extension and the reason instead of `[object Object]` per agent

## [0.18.0] - 2026-10-14

- verify() is fail-closed, and the claim is fenced as untrusted

## [0.17.0] - 2026-10-14

- builtin child agents report in a compressed, fixed shape

## [0.16.0] - 2026-10-01

- defaultModel for children that pin no model (pify-agents.json)

## [0.15.0] - 2026-10-01

- loopUntilDry, verify, refine and checkpoint as reviewed script globals


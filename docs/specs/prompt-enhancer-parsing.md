# Prompt enhancer: tolerant parsing, strict output contract

Status: implemented in `packages/shared/src/prompt-enhancer/pipeline.ts`.
Owner: shared enhancer pipeline; used by the Host service and CLI `/enhance`.

## Goal

The enhancer model must return one JSON object with `enhancedText`. Real models sometimes wrap it in a
sentence or a fence. Dropping a valid enhancement because of a lead-in costs the user a whole retry, so
the parser recovers the object while still rejecting answers that do not carry the documented shape.

## Rules

- Thinking blocks (`<think>…</think>`) are removed before parsing.
- A fenced JSON block is parsed directly.
- If the whole answer is not JSON, the first balanced `{…}` object is extracted, honoring braces inside
  JSON strings; the object is accepted only when it has a non-empty string `enhancedText`.
- A plain-text answer is accepted as the enhanced prompt, but a common lead-in
  ("Here is the improved prompt:", "Улучшенный промпт:" and their equivalents) is stripped first.
- `addedClarifications` and `assumptions` are trimmed and deduplicated case-insensitively; empty items
  are dropped before the documented count limits are applied.
- Everything else keeps failing loudly: an empty answer is `empty_result`, a non-object JSON payload is
  `model_failed`, and a dropped protected `@`/`$` mention is retried once and then fails with
  `unsupported_changes`.

## Acceptance scenarios

- A JSON object preceded by prose is parsed as an object, not as a plain prompt.
- A plain prompt with a colon lead-in loses the lead-in and keeps the instruction.
- Duplicate clarifications collapse to one entry.
- A response without `enhancedText` still fails, so a malformed object cannot silently replace the
  author's draft.

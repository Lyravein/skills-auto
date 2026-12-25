---
name: refactor
description: Restructure code without changing behavior by extracting helpers, renaming symbols, and removing duplication
triggers:
  - refactor
  - rapikan kode
  - refactoring
  - bersihkan kode
---

# Refactor

Use this skill when the request asks to tidy, restructure, or clean up code
without changing what it does.

## Process

1. Pin the current behavior first. Identify existing tests or add a small test
   that captures the contract before touching the code.
2. Make one kind of change at a time: rename, extract, inline, or deduplicate.
   Run the tests after each step.
3. Extract a helper only when the same idea appears more than once or when the
   function body becomes easier to scan.
4. Rename symbols so the name states the role. Prefer full words over
   abbreviations that need a comment.
5. Remove dead branches and unused parameters only after confirming nothing
   dynamic reaches them.
6. Stop when readability stops improving. Smaller diffs are easier to review.

## Guardrails

- No behavior changes in a refactor. Move behavior changes to a separate commit.
- Do not reformat unrelated code. Keep the diff focused on the target.

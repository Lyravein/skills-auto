---
name: code-review
description: Review code changes for bugs, security issues, edge cases, and maintainability, then report findings ordered by severity
triggers:
  - review kode
  - code review
  - review code
  - periksa kode
---

# Code Review

Use this skill when the request asks for a code review, a pull request review, or
a check for bugs and security problems.

## Process

1. Read the diff and the surrounding code. Understand the intended behavior
   before judging the implementation.
2. List findings by severity: critical, high, medium, low, nit. Put the risk
   and a concrete fix in every finding.
3. Check inputs and boundaries first: empty values, null, large numbers, unicode,
   time zones, and concurrent calls.
4. Check security: injection, path traversal, unsafe deserialization, secrets in
   logs, and missing authorization checks.
5. Check maintainability: dead code, duplicated logic, unclear names, and tests
   that do not cover the failure path.
6. Say clearly what looks correct. Do not invent problems to fill a quota.

## Output

- One line per finding: severity, file and line, problem, suggested fix.
- End with a short verdict: approve, approve with nits, or request changes.

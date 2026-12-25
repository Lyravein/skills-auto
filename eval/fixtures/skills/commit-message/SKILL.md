---
name: commit-message
description: Write clear conventional commit messages from a diff or list of changes, with type, scope, and short imperative summary
triggers:
  - commit message
  - pesan commit
  - buat commit
  - commit msg
---

# Commit Message

Use this skill when the request asks for a commit message or a summary of changes
for version control.

## Format

```text
<type>(<scope>): <summary>

<body: why the change is needed, wrapped at 72 columns>

<footer: breaking changes or issue references>
```

## Rules

- Types: feat, fix, docs, refactor, test, chore, perf, build, ci.
- Summary uses imperative mood, lowercase, no trailing period, 72 characters or
  fewer.
- Scope is optional and names the module, file, or area that changed.
- Body explains why, not what. The diff already shows what changed.
- Mark breaking changes with `BREAKING CHANGE:` in the footer.
- One commit message per logical change. Do not mix refactor and behavior
  changes in one message.

---
name: auto-skill-router
description: Fallback router for when skills-auto hooks are unavailable. Finds the best matching installed skill for the current request and loads its instructions.
---

# Auto Skill Router

Use this skill only when the `skills-auto` hooks are not active in this session and the user's request clearly matches one of the installed skills, but that skill's instructions are not in context yet.

1. Run the router for the current request. The CLI lives at `bin/skills-route.mjs` in the plugin root (the parent of this `skills/` directory), or as `skills-route` on `PATH`:

   ```bash
   node <plugin-root>/bin/skills-route.mjs route --prompt "<the user's request>" --format text
   ```

2. If the output is empty, no skill matches well enough. Continue without a skill.
3. If the output contains an `<auto_selected_skill ...>` block, follow the instructions inside it for the rest of the task. Read referenced files from the skill's `path` directory when the skill tells you to.
4. Do not run the router on every turn. Run it only when the request looks like it needs a specialized skill and none is loaded.

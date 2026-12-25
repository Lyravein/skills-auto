---
name: switch-reset
description: Turn off on-demand Antigravity plugins that skills-auto tracked. Use when the user runs /switch-reset or asks to free plugin token budget.
---

# Switch Reset

Disable plugins that were enabled on demand and are no longer needed.

1. Read the `trackedOnDemand` plugin names from `~/.cache/skills-auto/usage.json`. When `switcher.dataDir` or `SKILLS_AUTO_DATA_DIR` points elsewhere, read `usage.json` in that configured data directory instead.
2. Build the disable list from `trackedOnDemand` plus any explicit plugin names the user asked to disable. Check `~/.gemini/config/config.json` to confirm which plugins are enabled. Do not rely on `agy plugin list`, because inside the Antigravity sandbox it can report stale or wrong status.
3. Skip any name listed in `switcher.keep` (default `skills-auto`) and any name listed in `switcher.ignore`.
4. Disable each remaining plugin with one command per plugin, running it with `BypassSandbox: true`:

   ```bash
   agy plugin disable <plugin>
   ```

5. Never disable a plugin that is neither in `trackedOnDemand` nor explicitly named by the user.
6. Summarize the disabled plugin count and the token budget that was freed.

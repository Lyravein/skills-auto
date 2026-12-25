---
name: switch-use
description: Enable a disabled Antigravity plugin on demand. Use when the user runs /switch-use or asks to activate a plugin that is currently disabled.
---

# Switch Use

Enable one disabled Antigravity plugin so it can work in the current task.

1. Extract the plugin name from the user's request after `/switch-use`. If no name was given, ask for one.
2. Validate the name. It must match `[A-Za-z0-9._-]` and be 1 to 100 characters long. Reject anything else.
3. When unsure about the exact name, run `agy plugin list` first and pick the matching plugin.
4. Enable the plugin with a single command, running it with `BypassSandbox: true`:

   ```bash
   agy plugin enable <plugin>
   ```

5. Never interpolate user text into a shell string. Pass the validated plugin name as one argument.
6. Delegate the actual task to a fresh `self` subagent. The subagent loads the plugin skill after activation.
7. Summarize which plugin was enabled and what will happen next.

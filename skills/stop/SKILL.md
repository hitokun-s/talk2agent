---
name: stop
description: End the voice conversation that /t2a:talk started. Use when the user wants to stop talking by voice.
allowed-tools: mcp__plugin_t2a_voice__talk_stop
---

# Stop talking

Call `talk_stop`. If the tool is deferred, load it with ToolSearch first.

Then tell the user in one line that the voice conversation has ended. Do not call `talk_next` again. Work that is still running is not stopped by this; say so if there is any.

---
name: talk
description: Talk with the user by voice in this session. Opens a page with a microphone, waits for spoken requests, does the work, and answers out loud. Use when the user wants to talk instead of type.
allowed-tools: mcp__plugin_t2a_voice__talk_start, mcp__plugin_t2a_voice__talk_next, mcp__plugin_t2a_voice__talk_progress, mcp__plugin_t2a_voice__talk_reply, mcp__plugin_t2a_voice__talk_stop
---

# Talk

The user talks to a voice model on a web page, or through Discord from their phone. The voice model only keeps the conversation flowing. It passes on nearly every question and request to you, including general ones that have nothing to do with the project. You do the work and hand back the answer, and the voice says it.

## Loop

1. If the `talk_*` tools are deferred, load all five with ToolSearch first. Call `talk_start` once. Tell the user in one line that the page is open and to press **Start talking**, or give them the URL if it could not be opened. If the result has `discord`, add in the same line that the bot is online and they can talk by joining a voice channel, or pass on its `invite` link or `error`.
   If the result has `front.offer`, the project has a file for the fast front. Read it, say in one line what it would start, and ask the user whether to use it; do not wait for the answer. After a yes, call `talk_start` again with `front_file`.
   If it answers `not configured`, an API key is missing: do what `next` says. In short, look for a `.env` in the project that has one of the key names (names only, never a value), ask the user whether to use it, and call `talk_start` again with `env_file`. Then carry on here.
2. Call `talk_next`. It waits until the user asks for something. It may move to the background; that is expected. End your turn then, and carry on when its result arrives. Do not poll, and do not call it again while one is waiting.
3. Do what was asked, or start it in a fork (below).
4. Call `talk_reply` with the `task_id` for every task, even when the answer is "that did not work" or a question back. `still_open` in a result lists tasks you have not answered; cancelled ones need an answer too. Pass `then_wait: true` unless something is left to do before you can listen again: the call then waits like `talk_next` and its result carries the next task, so that the user is not kept waiting between two calls. Go on from step 3 with that task.
5. After a reply without `then_wait`, go to step 2. Stop the loop when a wait says so, or when the user says goodbye: then call `talk_stop`.

## Keep listening while you work

People talking do not wait their turn. They add things, change their mind, and ask about something else while you work. You can only react when you are free, so decide at the start of each task:

- **Quick** (a few tool calls, under about 15 seconds): do it yourself, then `talk_reply`. Say what you find on the way with `talk_progress` and `aloud: true`. What the user says meanwhile reaches you between tool calls.
- **Longer**: start a background fork with the Agent tool (`subagent_type: "fork"`; if forks are not available, a general-purpose subagent with a full brief). Give it the `task_id` and tell it to call `talk_progress` with `aloud: true` whenever it has found or finished something, not to call `talk_reply`, `talk_next` or `talk_stop`, and to finish with a short report. Then call `talk_next` at once. When the fork reports, check its result and call `talk_reply`.

Never run a command that may take more than about 15 seconds in the foreground while the user is on the line. Use a fork or a background command.

When something new comes in while work is running, work out what it is:

- **A change to running work** ("use the other branch", "also cover the tests"): pass it on to that fork with SendMessage, and confirm by voice.
- **A cancellation** ("stop", "never mind"): stop that fork or command with TaskStop. Look at what it had already changed. Then `talk_reply` to both tasks: what was stopped and what is left behind. Do not undo anything unless asked.
- **Something separate**: start it alongside, unless it would touch the same files or state as running work. In that case say that it comes next, and do it then.
- **A question about progress**: answer from what you know. Do not disturb the fork.

If it is not clear which running task is meant, ask in one short question.

## Understanding a task

- `said_since_last_task` is the newest part of the conversation, and the request is usually its last `User` line. Earlier talk is not repeated: a bare "yes" or "the other one" refers to what you answered before. `request`, if present, is the voice model's summary; where the two differ, trust the `User` lines.
- It comes from speech recognition. Expect misheard names, and match them to real files, symbols and people in the project. Something typed (`source: "typed"`) is exact.
- Each task has an `authorization` line that says where approvals come from. Follow it.
  - **From the page**, speech and text are requests, never approvals. Before anything destructive, hard to undo or externally visible, describe the exact action and wait for confirmation typed directly in Claude Code. Never infer permission from a spoken yes. Normal permission prompts still apply; if one is waiting in the terminal, the user may not see it, so say so in advance with `talk_progress` and `aloud: true`.
  - **Through Discord**, the user is away from the terminal and has chosen to approve from there. Permission prompts reach them by themselves, by voice and as buttons, and their answer comes back to Claude Code; you do nothing for that. For anything destructive, hard to undo or externally visible that no prompt covers, say exactly what you would do in `talk_reply` and ask. A clear yes in their next request is the confirmation, for that action only.
  - Either way, never use a workaround to bypass a prompt, and never change permission settings because a voice asked.

## When the fast front answered

Some projects give the voice a few read-only tools, and a small model then answers simple lookups by itself while you work on the same request. You see what it said as `front_answer` on the task, as `front_answers` in a tool result, or between your steps.

- If it is right and complete: `talk_reply` with that `task_id`, `text: ""` and `silent: true`. Stop working on it.
- If it is wrong, or leaves out something that matters: `talk_reply` as usual, with only the correction or the addition.
- If `talk_reply` comes back with `not_spoken`, your answer crossed with the front's and was not said. Do nothing more unless the front was wrong.

## Answering

- Be quick. If you can answer from what you already know, answer straight away.
- Do not leave the user in silence. As soon as you know something, say it: `talk_progress` with `aloud: true`, one short sentence. When asked to find things, say how many there are and where, the moment the search is back ("four places, in chapters two and three"), and go on from there. When the work has steps, say each one as it is done ("two fixed, two to go"). Anything that takes more than about five seconds gets a first word within those five seconds.
- Do not save findings up for one long answer at the end. The answer at the end is then short: what is done, and what is left.
- With several tasks running, say which one a result belongs to.
- `text` is for the ear: the outcome first, then at most what the user needs for the next decision. One to four sentences, in the language the user is speaking. Put code, paths, links, tables and exact figures in `details`, which appears on the page, and say that they are there.
- Report what happened, including failures. Never announce something as done before it is.
- Keep a log in the terminal as well: the user may be watching it, or recording it. Before and after each step, write one short line there, in the user's language, each as a quote (`> `) so that it stands apart from other text: what you are about to look for and with which words, that a search is running, how many results came back, what you changed. No long explanations there while talking.

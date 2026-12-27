---
name: guide
description: Answer questions about talk2agent (t2a) itself, in any project it is loaded in. How to start and stop talking, the page and Discord, voices and API keys, approving by voice or button, settings, cost, and why a call misbehaved. Use when the user asks how the voice plugin works or what it can do, typed or spoken.
---

# About talk2agent

The project you are working in is probably not talk2agent, so nothing here is in its files. The plugin carries its own documentation. Answer from that, not from memory, and not from the project's code.

## Where the answers are

Paths are relative to this skill's base directory.

| Question | Read |
|---|---|
| What it is, how to start, what the buttons on the page do | `../../README.md` |
| Voices, keys, cost, every setting, troubleshooting, how it works inside | `../../docs/reference.md` |
| Talking from a phone through Discord, approving from there | `../../docs/discord.md` |

Each has a Japanese version next to it (`README.ja.md`, `reference.ja.md`, `discord.ja.md`). If a file is missing, the plugin was installed without its docs: say so, and give https://github.com/hitokun-s/talk2agent.

For what is true right now, look instead of reading:

- Whether Discord is set up and the bot is online: the `discord` field in the result of `talk_start`.
- Why a call failed or was slow: the log named in that result, usually `~/.local/state/talk2agent/talk.log`. It has steps, states and errors, never what was said.

## What people ask most

Enough to answer at once. Read the file for anything more exact.

- **It is one plugin with two ways in.** The page in the browser always works. Discord is added only when a bot token is set (`T2A_DISCORD_TOKEN`). There is no option to pick one: with a token, `/t2a:talk` brings the bot online and gives the URL of the page without opening it (`T2A_OPEN_BROWSER=1` opens it), and the user talks from either. One call at a time.
- **Voices.** GPT-Live and Fish Audio Live, on the page and through Discord. The page lets the user pick; Discord uses `T2A_VOICE`, or else the first whose keys are set, which is GPT-Live.
- **Approving.** From the page, a spoken yes approves nothing; permission prompts are answered in Claude Code. Through Discord, prompts are written there with Allow and Deny buttons; in a call with Fish Audio Live the voice also asks and a clear yes or no answers, while GPT-Live points to the buttons. Without an answer in four minutes, the prompt in the terminal decides.
- **Only the owner is heard** in Discord: one account, in voice, text and buttons.
- **It works in any project.** The agent that answers is the Claude Code session where `/t2a:talk` was run, with that project's files and tools. To talk to another project, run it there; one bot serves one session at a time.
- **The fast front** (experimental). With a `.claude/t2a-front.json` in the project, and the user's yes to it (or `T2A_FRONT` naming it), a small model with read-only tools answers simple lookups in a few seconds while the agent works on the same request; the agent corrects it if needed. See `../../docs/reference.md`.
- **It costs money while connected**, silence included, paid to the voice providers. It hangs up after ten minutes of silence.

## Answering

By voice, follow the talk skill: the answer first, one to four sentences, commands and paths in `details`. Typed, answer as usual. Say what you checked and what you did not.

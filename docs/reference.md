# [talk2agent](../README.md) reference

## Setup and updates

- Leave the plugin fields empty to use `OPENAI_API_KEY` and `FISH_API_KEY` from your shell. If keys are missing, Claude checks for a project `.env` and asks before using it.
- Update the plugin in `/plugin`, then restart Claude Code.
- Interruption requires Claude Code function hooks. Normally you can just speak and wait for Claude to finish the current step.

## Voices

| | GPT-Live | Fish Audio Live 3 |
|---|---|---|
| Model | `gpt-live-1.1` | `live-3`, plus a small LLM that writes the words |
| Keys | OpenAI | OpenAI + Fish Audio |
| Audio path | browser ⇄ OpenAI (WebRTC). Through Discord: your machine ⇄ OpenAI (WebSocket) | browser ⇄ your machine ⇄ Fish Audio |

You pay the providers directly; see [OpenAI](https://developers.openai.com/api/docs/pricing) and [Fish Audio](https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits) for prices. Both charge for connected time, including silence. talk2agent hangs up when you close the tab, and after 10 minutes of silence (30 while the agent is working).

## How it works

A speech-to-speech model and Claude Code never talk to each other directly. One local process sits between them: an MCP server that Claude Code starts with the plugin, which also serves the page. On one side it speaks the voice provider's protocol, on the other it is a set of MCP tools.

### With GPT-Live

![talk2agent with OpenAI GPT-Live](architecture-gpt-live.png)

GPT-Live has a feature made for this: **client delegation**. The session is created with `delegation: { type: "client" }`, so the model does the talking but hands the thinking to whoever is attached to the session.

1. **You speak.** Audio goes straight from the browser to OpenAI over WebRTC. The local process only passes the handshake on, so the API key never reaches the browser.
2. **GPT-Live chats, and delegates anything real.** The local process is attached to the same session over a sideband WebSocket (`/v1/live/sessions/{id}/attach`). A hand-over arrives there as `session.delegation.created` and goes into a queue.
3. **Claude Code does the work.** Its `talk_next` tool call has been waiting for exactly this, and returns with the request. Claude works in your session, with your tools and permissions, and answers with `talk_reply`.
4. **GPT-Live says the answer.** The local process sends the text back on the WebSocket as `session.commentary.append`. Code, paths and links go to the page instead.

### With Fish Audio Live

![talk2agent with Fish Audio Live](architecture-fish-live.png)

Fish Audio Live hears, takes turns and speaks, but something else has to write the words. By default, an OpenAI text model writes the replies and uses its only tool, `ask_agent`, to hand requests to Claude Code. Here the audio passes through the local process. From the hub onwards, everything is the same.

### On the Claude Code side

- `talk_reply` with `then_wait` answers and waits for your next request in one call. Without it Claude would need a second step to listen again, and you would wait through it.
- `talk_next` waits until you ask for something. Claude Code moves long tool calls to the background, so the terminal stays usable, and wakes Claude when a request arrives.
- Longer work runs in a background fork, so that Claude is free to hear you.
- For short work, a hook passes on what you say between two tool calls.

### The fast front (experimental)

Every request costs the agent a turn, which takes several seconds even when the answer is one lookup away. A project can give talk2agent a few read-only tools, and then each request goes two ways at once:

- to the agent, as always;
- to a small model (the one that writes the words for Fish Audio Live, `T2A_LLM_MODEL`) that may call those tools.

The small model starts as soon as your words have settled for 0.3 seconds, before the voice has decided to hand them over, so every utterance costs one call of it. When a tool shows the complete answer, it says it, typically in two to four seconds. In every other case it passes, which costs nothing, because the agent is already at work. The agent is told what the front said, with the task or between its steps, and either closes the task without a word (`talk_reply` with `silent: true`) or says the correction. An answer of the agent that crosses with the front's is not spoken twice.

To set it up, put a file at `.claude/t2a-front.json` in the project. It has the shape of `.mcp.json`. Because it starts programs, a file that merely lies in a project is not used by itself: when you start talking, Claude tells you what it would start and asks. To skip the question, name the file yourself with `T2A_FRONT` (a path relative to the project, such as `.claude/t2a-front.json`, then counts in every project that has one).

```json
{
  "mcpServers": {
    "notes": { "command": "node", "args": ["scripts/notes-mcp.mjs"], "env": { "READ_ONLY": "1" }, "tools": ["search", "show"] }
  },
  "notes": "skills/notes/SKILL.md"
}
```

- The servers are started by talk2agent, apart from the ones Claude Code runs, in the project folder, when you start talking. They get the environment of their entry, not the keys of the voice providers.
- `tools` limits a server to the tools named. Without it, all of its tools are offered.
- `notes` is a text file, relative to this file, that tells the small model how to use the tools. A skill of the project fits.
- **Give it only tools that cannot change anything.** These calls do not pass Claude Code's permission prompts. The small model is told to look things up only, but a tool that can write will sooner or later be used to.

## Settings

Environment variables, all optional.

| Variable | Default | |
|---|---|---|
| `OPENAI_API_KEY`, `FISH_API_KEY` | | Used when the plugin options are empty |
| `T2A_ENV_FILE` | | Read the variables in this table from a `.env` file |
| `T2A_VOICE` | first usable | `gpt-live` or `fish-live` |
| `T2A_GPT_LIVE_MODEL` | `gpt-live-1.1` | |
| `T2A_GPT_LIVE_VOICE` | chosen on the page | A [GPT-Live voice](https://developers.openai.com/api/docs/guides/live-conversations#voice-options) |
| `T2A_FISH_VOICE` | chosen on the page | A Fish Voice Library reference ID |
| `T2A_LLM_MODEL` | `gpt-6-luna` | Writes the words for Fish Audio Live |
| `T2A_LLM_BASE_URL`, `T2A_LLM_API_KEY` | OpenAI | Advanced provider override for Fish Audio (see below) |
| `T2A_LLM_EFFORT` | `none` on OpenAI | Sent as `reasoning_effort` |
| `T2A_PORT` | `8890` | The next free port is used if it is taken |
| `T2A_IDLE_MINUTES` | `10` | |
| `T2A_OPEN_BROWSER` | `1`, or `0` with a Discord bot token | `0` only prints the URL; `1` opens the page |
| `T2A_BARGE_IN` | `1` | Through Discord with GPT-Live: `0` lets the voice finish what it has when you talk over it. For noisy places, or a phone on speaker, where it breaks off by itself |
| `T2A_FRONT` | asked when the project has `.claude/t2a-front.json` | The file of [the fast front](#the-fast-front-experimental) to use without asking; `0` for never |
| `T2A_LOG` | on | Diagnostic log; `0` for none, or a path |
| `T2A_DISCORD_TOKEN` and others | | [Talking through Discord](discord.md) |

**Advanced option outside official support.** For Fish Audio, you can replace OpenAI with a Chat Completions provider that supports streaming and tool calls. Set `T2A_LLM_BASE_URL`, `T2A_LLM_API_KEY` and `T2A_LLM_MODEL` for that provider. You still need your Fish Audio key.

**When a call does not work**, look at `~/.local/state/talk2agent/talk.log`. It records the steps of each call, connection states and error messages, and never what was said or any key. `T2A_LOG=0` turns it off; `T2A_LOG=/some/path` moves it.

**Over SSH**, forward the port and open the printed URL on your own computer: `ssh -L 8890:localhost:8890 host`. Browsers allow the microphone on `localhost` without HTTPS.

## Adding a voice

Implement `Voice` from [`src/voices/types.ts`](../src/voices/types.ts) and add it to the list in [`src/main.ts`](../src/main.ts). A voice does three things: carry audio, report what was said, and raise a task when the user wants work done. The three kinds of speech model fit like this:

- **Delegates by itself**, like GPT-Live: turn its event into a task.
- **Calls functions**, like OpenAI Realtime or Gemini Live: offer one function, "ask the agent".
- **Only listens and speaks**, like Fish Audio Live: put a small LLM in between. `fish-dialogue.ts` does that.

## Other agents

Only Claude Code is supported. The voice server uses MCP. The Claude Code plugin lives in `skills/`, `hooks/` and `.claude-plugin/`.

## Development

```
npm install
npm run check              # lint, types, tests, build
npm run test:controls      # Claude Code steering tests (requires the Claude CLI)
npm run format             # fix formatting and lint findings
claude --plugin-dir .      # try your copy
```

`dist/` is committed because plugins are installed straight from the repository. Run `npm run build` before you commit.

After a change, the running session still has the old server. Hang up, run `npm run build`, then in Claude Code open `/mcp` and reconnect `plugin:t2a:voice`, and ask Claude to start talking again. `/reload-plugins` reloads the skill and the hook, but not the running server. If `plugin:t2a:voice` is missing, exit Claude Code and run `claude --plugin-dir /path/to/talk2agent --continue` from the same directory, using the absolute path to your checkout.

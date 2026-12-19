# talk2agent

**A speech-to-speech model + Claude Code.** Talk, out loud, to the session you already have open.

> [!IMPORTANT]
> **Both officially supported setups require an OpenAI API key.** Voice API usage is billed separately from Claude Code.
>
> - **GPT-Live** needs only your OpenAI key.
> - **Fish Audio Live 3** also needs a Fish Audio key.

```
you  ⇄  realtime voice model (GPT-Live, Fish Audio Live)  ⇄  talk2agent  ⇄  your Claude Code session
        does the talking                                     MCP           does the thinking and the work
```

[日本語](README.ja.md)

You speak in a browser tab. A full-duplex voice model holds the conversation, with interruptions, small talk and all. Whatever you ask, question or task, goes to the Claude Code session in your terminal, with that session's context, tools and permissions. The answer comes back spoken. Code, paths and links appear on the page.

- **Same session.** It is not a new agent. "Undo what we just did" works, because the agent you talk to is the one that did it.
- **Talk while it works.** Add to a running task, cancel it, or start another one next to it.
- **Two voices so far**: OpenAI GPT-Live and Fish Audio Live 3. Adding one means writing one file.
- **Works where dictation does not**: WSL, SSH, containers. Only the browser needs a microphone.

![The talk2agent page during a call](docs/screenshot.png)

Claude Code’s answer appears on the page as soon as it arrives, even if playback stalls. During a Fish Audio call, the voice reads the agent’s answer directly.

## Install

You need Claude Code, Node.js 20 or later, and the API key or keys listed above for your chosen voice.

```
/plugin marketplace add hitokun-s/talk2agent
/plugin install t2a@talk2agent
```

Claude Code asks for the keys. You can leave the fields empty and set `OPENAI_API_KEY` in your shell. For Fish Audio, also set `FISH_API_KEY`. If no key is set, Claude looks for one in a `.env` file of your project, asks whether to use it, and carries on without a restart.

In Claude Code, press **Call** above the prompt in the terminal or the desktop app’s Code tab. If you don’t see the controls, use the existing command:

```
/t2a:talk
```

The call page opens automatically in your browser. Press **Start talking** and allow microphone access if prompted. You can now talk to Claude Code. Headphones help if your speakers are loud.

If you’re using SSH, forward the port shown in the URL Claude Code gives you, then open that URL in your local browser.

You do not have to remember the command. Asking in your own words works too: "let's talk", "start voice", "t2a 起動して". To end, say goodbye, press **Hang up**, or type `/t2a:stop`.

| To | Do this |
|---|---|
| Start talking | `/t2a:talk`, or ask for it in your own words |
| Listen without sending your voice | Press **Mute mic** before or during a call. You can still type and hear replies. The mic stays muted across calls until you unmute or reload the page. |
| Pause | Press **Hang up**. Claude keeps waiting; press **Start talking** to go on. |
| Stop | Say goodbye, or `/t2a:stop` |
| Change voice, language, speaker or pace | The selectors at the top of the page. Pace can be changed during a call. |
| Give an exact name, path or link | Type it in the box at the bottom of the page |
| Get a new version | Update the plugin in `/plugin`, then restart Claude Code |

### Controls above the Claude Code prompt

| Button | What it does | Keyboard alternative |
|---|---|---|
| **Call** | Opens the page. Press **Start talking** in the browser to connect your microphone. | `/t2a:talk` |
| **Mute / Unmute** | Changes the browser mic. The label updates when the page confirms the change. | `/t2a-mute` |
| **Steer** | Interrupts the main turn to take a waiting request. Appears while Claude is working and a request is queued. | `/t2a-steer` |
| **Hang up** | Ends voice mode and releases the listener. The browser’s own Hang up button only pauses the call. | `/t2a-hangup` |

**Steer can stop a running tool.** It does not undo edits or stop independent background tasks. To let the current step finish, just speak and wait. The count shows requests waiting for Claude, not partial speech. The controls require Claude Code function hooks. They were tested with Claude Code 2.1.353’s terminal and desktop test surfaces.

## Voices

| | GPT-Live | Fish Audio Live 3 |
|---|---|---|
| Model | `gpt-live-1.1` | `live-3`, plus a small LLM that writes the words |
| Keys | OpenAI | OpenAI + Fish Audio |
| Audio path | browser ⇄ OpenAI (WebRTC) | browser ⇄ your machine ⇄ Fish Audio |

You pay the providers directly; see [OpenAI](https://developers.openai.com/api/docs/pricing) and [Fish Audio](https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits) for prices. Both charge for connected time, including silence. talk2agent hangs up when you close the tab, and after 10 minutes of silence (30 while the agent is working).

## How it works

A speech-to-speech model and Claude Code never talk to each other directly. One local process sits between them: an MCP server that Claude Code starts with the plugin, which also serves the page. On one side it speaks the voice provider's protocol, on the other it is a set of MCP tools.

### With GPT-Live

![talk2agent with OpenAI GPT-Live](docs/architecture-gpt-live.png)

GPT-Live has a feature made for this: **client delegation**. The session is created with `delegation: { type: "client" }`, so the model does the talking but hands the thinking to whoever is attached to the session.

1. **You speak.** Audio goes straight from the browser to OpenAI over WebRTC. The local process only passes the handshake on, so the API key never reaches the browser.
2. **GPT-Live chats, and delegates anything real.** The local process is attached to the same session over a sideband WebSocket (`/v1/live/sessions/{id}/attach`). A hand-over arrives there as `session.delegation.created` and goes into a queue.
3. **Claude Code does the work.** Its `talk_next` tool call has been waiting for exactly this, and returns with the request. Claude works in your session, with your tools and permissions, and answers with `talk_reply`.
4. **GPT-Live says the answer.** The local process sends the text back on the WebSocket as `session.commentary.append`. Code, paths and links go to the page instead.

### With Fish Audio Live

![talk2agent with Fish Audio Live](docs/architecture-fish-live.png)

Fish Audio Live hears, takes turns and speaks, but something else has to write the words. By default, an OpenAI text model writes the replies and uses its only tool, `ask_agent`, to hand requests to Claude Code. Here the audio passes through the local process. From the hub onwards, everything is the same.

### On the Claude Code side

- `talk_next` waits until you ask for something. Claude Code moves long tool calls to the background, so the terminal stays usable, and wakes Claude when a request arrives.
- Longer work runs in a background fork, so that Claude is free to hear you.
- For short work, a hook passes on what you say between two tool calls.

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
| `T2A_OPEN_BROWSER` | `1` | `0` only prints the URL |
| `T2A_LOG` | on | Diagnostic log; `0` for none, or a path |

**Advanced option outside official support.** For Fish Audio, you can replace OpenAI with a Chat Completions provider that supports streaming and tool calls. Set `T2A_LLM_BASE_URL`, `T2A_LLM_API_KEY` and `T2A_LLM_MODEL` for that provider. You still need your Fish Audio key.

**When a call does not work**, look at `~/.local/state/talk2agent/talk.log`. It records the steps of each call, connection states and error messages, and never what was said or any key. `T2A_LOG=0` turns it off; `T2A_LOG=/some/path` moves it.

**Over SSH**, forward the port and open the printed URL on your own computer: `ssh -L 8890:localhost:8890 host`. Browsers allow the microphone on `localhost` without HTTPS.

## Safety

- When Claude Code asks for permission during a call, the page and voice alert you. Review and answer in Claude Code. The notification sends no command, arguments or path and returns no permission decision.
- The skill instructs Claude to get confirmation directly in Claude Code before destructive or external actions. Speech and browser text cannot answer the permission dialog. The skill itself is guidance, so keep Claude Code’s permission checks enabled.
- The page is served on `127.0.0.1` only. Its socket needs a random token from the URL and refuses other websites.
- API keys stay in the local process. Audio and transcripts go to the voice provider you choose, and answers you hear pass through it as well.

## Adding a voice

Implement `Voice` from [`src/voices/types.ts`](src/voices/types.ts) and add it to the list in [`src/main.ts`](src/main.ts). A voice does three things: carry audio, report what was said, and raise a task when the user wants work done. The three kinds of speech model fit like this:

- **Delegates by itself**, like GPT-Live: turn its event into a task.
- **Calls functions**, like OpenAI Realtime or Gemini Live: offer one function, "ask the agent".
- **Only listens and speaks**, like Fish Audio Live: put a small LLM in between. `fish-dialogue.ts` does that.

## Other agents

The process is an ordinary MCP server, so other agents can call the same tools. Only Claude Code is supported for now; the parts that belong to it are `skills/`, `hooks/` and `.claude-plugin/`.

## Development

```
npm install
npm run check              # lint, types, tests, build
npm run test:controls      # Claude Code UI tests (requires the Claude CLI)
npm run format             # fix formatting and lint findings
claude --plugin-dir .      # try your copy
```

`dist/` is committed because plugins are installed straight from the repository. Run `npm run build` before you commit.

After a change, the running session still has the old server. Hang up, run `npm run build`, then in Claude Code open `/mcp` and reconnect `plugin:t2a:voice`, and ask Claude to start talking again. `/reload-plugins` reloads the skill and the hook, but not the running server. If `plugin:t2a:voice` is missing, exit Claude Code and run `claude --plugin-dir /path/to/talk2agent --continue` from the same directory, using the absolute path to your checkout.

Each call is logged to `~/.local/state/talk2agent/talk.log` (events and timings, never what was said).

## License

[MIT](LICENSE). Not affiliated with Anthropic, OpenAI or Fish Audio.

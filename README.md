# talk2agent

**Give Claude Code voice instructions in real time.**

Pick up where you left off in your current session. A speech-to-speech (S2S) model keeps the conversation going while Claude Code works, so you can add details or change direction mid-task.

[日本語](README.ja.md)

> [!IMPORTANT]
> **All supported setups require an OpenAI API key.** That’s all GPT-Live needs. Fish Audio Live 3 also requires a Fish Audio key.
> Voice usage is billed separately from Claude Code, including time connected with your mic muted.

## Get started

With Claude Code and Node.js 20 or later installed, run these commands in Claude Code.

```
/plugin marketplace add hitokun-s/talk2agent
/plugin install t2a@talk2agent
```

1. Enter your API key when prompted.
2. Tell Claude Code **“Let’s talk by voice.”**
3. Your browser opens automatically. Press **Start talking** and allow microphone access.

You can also start with `/t2a:talk`.

![Sample call where the user interrupts a meeting summary to request Spanish and put decisions first](docs/screenshot.png)

## During a call

- **Mute mic** turns off your microphone. Claude keeps working, and you can still type and hear replies.
- **Pause** disconnects audio. Press **Start talking** to resume. **End voice mode** also stops Claude from listening. You can also use `/t2a:stop`.
- **Interrupt for queued requests** appears when Claude Code is working and a new request is waiting. It interrupts the current turn to take the request. This can stop a running tool. Existing edits remain and independent background tasks continue.

The page and voice alert you when Claude Code needs permission. **Approve or deny in Claude Code.** Audio, transcripts and replies pass through your chosen providers. Keep the call URL private.

## From your phone

Leave Claude Code running at home and talk to it through Discord: join a voice channel and a bot joins you. You can also type, read results, and answer permission prompts there, by button or by voice. It is an addition: without a bot token nothing changes, and with one the page and Discord both work. [Set up Discord](docs/discord.md).

[Voices, settings and troubleshooting](docs/reference.md) · [Discord](docs/discord.md) · [Development](docs/reference.md#development) · [MIT license](LICENSE)

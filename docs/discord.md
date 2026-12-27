# Talk from your phone, through [Discord](../README.md)

Claude Code keeps running on your computer. You join a voice channel in the Discord app, a bot joins it, and you talk. What you write in that channel is a typed request, results are written back there, and permission prompts arrive as buttons.

```
you, in the Discord app  ⇄  Discord  ⇄  the bot (talk2agent, on your computer)  ⇄  your Claude Code session
```

Only you are heard. The bot listens to one Discord account, its owner's, in voice, text and buttons alike. Other people in the channel hear the bot but cannot tell it anything.

## Set it up once

You need Node.js 22.12 or later. Both voices work here: **GPT-Live**, which needs only the OpenAI key, and **Fish Audio Live 3**. The audio passes through talk2agent on your computer, since there is no browser.

1. **Create the bot.** In the [Discord Developer Portal](https://discord.com/developers/applications), press **New Application**. On its **Bot** page, press **Reset Token** and copy the token. On the same page, turn on **Message Content Intent**; without it the bot only reads direct messages and messages that mention it.
2. **Give talk2agent the token.** In Claude Code, open `/plugin`, choose t2a, and fill in **Discord bot token**; then restart Claude Code. Or set `T2A_DISCORD_TOKEN` in your shell, or in a `.env` file named by `T2A_ENV_FILE`. Never paste it into a chat.
3. **Add the bot to a server.** A private server with only you in it is the right place: in Discord, press **+** and create one. Then run `/t2a:talk` in Claude Code. While the bot is in no server, Claude gives you an invite link; open it and pick your server.

## Talk

1. On your computer, run `/t2a:talk` in the Claude Code session you want to talk to, and leave it running.
2. On your phone, join a voice channel in the server. The bot joins within a few seconds and greets you.
3. Talk. Leave the channel to hang up.

After ten minutes of silence the bot hangs up by itself, so that a forgotten call stops costing money. Mute and unmute, or write in the channel, and it calls again.

| To | Do this |
|---|---|
| Type a name, a path or a link | Write in the voice channel's chat, or in a direct message to the bot |
| Read code, paths and links | They are written to the same chat |
| Work without a call | Write to the bot in a direct message. The answer comes back there |
| Answer a permission prompt | Press **Allow** or **Deny**, or write `yes` or `no`. With Fish Audio Live you can also say it |

## The page and Discord together

Discord is an addition, not a mode. Without `T2A_DISCORD_TOKEN`, nothing changes: `/t2a:talk` opens the page and Discord is never contacted. With the token, `/t2a:talk` brings the bot online and prints the URL of the page, and you talk from whichever you like.

- **One call at a time.** Starting a call in one place ends the call in the other.
- **Voices.** Both offer GPT-Live and Fish Audio Live. On the page you pick one; Discord uses `T2A_VOICE`, or else the first that has its keys, which is GPT-Live.
- **A spoken yes** approves only in a call through Discord with Fish Audio Live. From the page it approves nothing, as before.
- **The buttons** are written to Discord whenever the bot is online, also while you talk through the page.
- **Talking over the voice** stops it, with GPT-Live as well. In a noisy place, or with the phone on speaker, it may break off by itself; `T2A_BARGE_IN=0` then lets it finish what it has. The log says each time it was cut (`gpt-live.cut`).
- **The page stays closed.** With a bot token, `/t2a:talk` only prints the page's URL; open it when you want to talk from the browser. Set `T2A_OPEN_BROWSER=1` to have it opened every time, as without Discord.

## Permission, away from the terminal

From the page, a spoken yes never approves anything: you are at the computer, and the prompt in Claude Code is in front of you. Through Discord you are not, so talk2agent passes the prompt on and takes your answer:

- It is written to the chat, with what Claude Code wants to do and two buttons.
- In a call, the voice also tells you. With Fish Audio Live it asks, and a clear "yes" allows it and a clear "no" denies it; anything else leaves it open. GPT-Live cannot pass a spoken answer on, so it points you to the buttons.
- After four minutes without an answer, nothing is decided, and the prompt in the terminal stays as it was.

This is as safe as your Discord account: whoever can speak or press buttons as you can approve a command on your computer. Use a private server, keep two-factor authentication on, and keep Claude Code's own deny rules for what must never run. A deny rule cannot be approved from here.

## Settings

| Variable | Default | |
|---|---|---|
| `T2A_DISCORD_TOKEN` | | The bot's token. Without it there is no Discord |
| `T2A_DISCORD_USER` | the bot's owner | The one Discord user ID to listen to |
| `T2A_LANGUAGE` | from the system locale | The language of a call that starts without the page |
| `T2A_PACE` | `normal` | `slow`, `normal`, `fast` or `faster` |
| `T2A_VOICE` | first usable | `gpt-live` or `fish-live` |
| `T2A_GPT_LIVE_VOICE`, `T2A_FISH_VOICE` | | As for the page |

## When it does not work

`~/.local/state/talk2agent/talk.log` has a `discord.*` line for each step. The usual causes:

- **The bot does not join.** It needs the **Connect** and **Speak** permissions in that channel, and you have to be the account it listens to.
- **It joins but does not hear you.** Receiving audio is not a documented part of Discord's API; the library supports it, including Discord's end-to-end encryption, but a Discord update can break it. Update `@discordjs/voice`.
- **It ignores what you write in the channel.** The Message Content Intent is off. Mention the bot, or turn the intent on.

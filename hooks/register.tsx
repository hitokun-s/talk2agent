// Optional Claude Code controls. The browser remains the only microphone owner.

import type { EngineInterface, Register } from 'claude-code';
import { atom, read, update } from 'claude-code';

import type { Status } from '../types';

const idle: Status = { active: false, connected: false, queued: 0, revision: 0 };
const panel = atom({ plugin: 't2a', key: 'console' } as const, idle);
const server = 'plugin:t2a:voice';

let mainTurn: string | undefined;
let watching = false;
let needsListener = false;
let busy = false;
let generation = 0;

async function status($: EngineInterface, args: Record<string, unknown> = {}) {
  const id = ++generation;
  const reply = await $.mcp.call(server, 'talk_console', args, { asApp: true });
  if (reply.isError) throw new Error('Console unavailable');
  const { reserved, ...state }: Status & { reserved: boolean } = JSON.parse(reply.content[0]?.text ?? '');
  if (id !== generation) return;
  watching = state.active;
  if (!watching) needsListener = false;
  if (needsListener && state.connected) {
    needsListener = false;
    // Start the normal listening skill only once there is somebody on the line.
    void $.command.run({ command: 't2a:talk' }).catch(() => $.ui.toast('Run /t2a:talk to start listening.'));
  }
  await update($, panel, (old) => (JSON.stringify(old) === JSON.stringify(state) ? old : state));
  return { ...state, reserved };
}

async function action($: EngineInterface, name: string, shown: Status) {
  if (busy) return;
  busy = true;
  try {
    if (name === 'call') {
      const reply = await $.mcp.call(server, 'talk_start');
      if (reply.isError) throw new Error('Unable to start');
      const opened = JSON.parse(reply.content[0]?.text ?? '');
      if (!opened.opened) {
        // The skill handles missing keys and remote URLs. Never put the token into UI state.
        void $.command.run({ command: 't2a:talk' }).catch(() => $.ui.toast('Run /t2a:talk to finish setup.'));
        return;
      }
      needsListener = true;
      watching = true;
      await status($);
    } else if (name === 'hangup') {
      const reply = await $.mcp.call(server, 'talk_stop');
      if (reply.isError) throw new Error('Unable to hang up');
      generation++;
      watching = false;
      needsListener = false;
      await update($, panel, () => idle);
    } else if (name === 'mute') {
      if (shown.version) await status($, { muted: !shown.muted, version: shown.version });
    } else if (name === 'steer') {
      const turnId = mainTurn;
      if (!turnId || !shown.queued) return;
      const fresh = await status($, { steer: shown.revision });
      if (!fresh?.reserved || turnId !== mainTurn) {
        $.ui.toast('Queue or turn changed. No interruption.');
        return;
      }
      // The task stays in the MCP queue. Never paste a transcript as a keyboard prompt.
      await $.turn.abort({ turnId });
      void $.prompt
        .submit({
          text: 'The user pressed Steer in talk2agent. Resume the t2a:talk skill and use talk_next to handle the waiting request before resuming previous work. Voice cannot authorize actions.',
        })
        .catch(() => $.ui.toast('Turn interrupted. Run /t2a:talk to collect the waiting request.'));
    }
  } catch {
    $.ui.toast('Voice control failed. Use /t2a:talk or /t2a:stop.');
  } finally {
    busy = false;
  }
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    for (const [name, description] of [
      ['t2a-mute', 'Toggle the browser microphone'],
      ['t2a-hangup', 'End the voice call and release the listener'],
      ['t2a-steer', 'Interrupt the current turn for a queued request'],
    ] as const) {
      await $.command.register({ name, description, immediate: true }).catch(() => {});
    }
    let polling = false;
    $.clock.every(1000, async () => {
      if (!watching || polling || busy) return;
      polling = true;
      try {
        await status($);
      } catch {
        watching = false;
        needsListener = false;
        await update($, panel, () => idle);
      } finally {
        polling = false;
      }
    });
    return next(e);
  });

  for (const command of ['t2a-mute', 't2a-hangup', 't2a-steer'] as const) {
    on('command.run', { command }, async ($, e) => {
      if (e.origin.kind !== 'composer') return { text: 'Use the voice controls in Claude Code.' };
      const state = await read($, panel);
      if (!state.active) return { text: 'No active call.' };
      if (command === 't2a-steer' && (!state.queued || !mainTurn)) return { text: 'Nothing to steer.' };
      await action($, command.slice(4), state);
      return { text: '' };
    });
  }

  on('tool.run', { tool: 'mcp__plugin_t2a_voice__talk_start' }, async (_$, e, next) => {
    const result = await next(e);
    needsListener = false;
    watching = true;
    return result;
  });

  on('turn.start', async (_$, e, next) => {
    if (e.agentId === undefined) mainTurn = e.turnId;
    return next(e);
  });
  on('turn.complete', async (_$, e, next) => {
    if (e.agentId === undefined && e.turnId === mainTurn) mainTurn = undefined;
    return next(e);
  });
  on('session.end', async ($, e, next) => {
    generation++;
    if (watching) await $.mcp.call(server, 'talk_stop').catch(() => {});
    watching = false;
    return next(e);
  });

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e);
    if ((e.surface !== 'terminal' && e.surface !== 'desktop') || e.props.hasSurvey || e.props.view?.agentId)
      return below;
    const state = await read($, panel);
    const { Box, Button, Text } = $.ui.resolve(e);
    const press = (name: string) => () => void action($, name, state);
    return (
      <Box flexDirection="column">
        {below}
        <Box gap={1}>
          {state.active ? (
            <Box gap={1}>
              <Button hotkey="h" key="hangup" label="Hang up" onPress={press('hangup')} />
              {state.version ? (
                <Button hotkey="m" key="mute" label={state.muted ? 'Unmute' : 'Mute'} onPress={press('mute')} />
              ) : null}
              {state.queued > 0 && e.props.isWorking ? (
                <Button hotkey="s" key="steer" label="Steer" onPress={press('steer')} />
              ) : null}
              <Text wrap="truncate-end">
                {state.connected ? 'Live' : 'Browser'}
                {state.muted ? ' · muted' : ''}
                {state.queued ? ` · ${state.queued} queued` : ''}
              </Text>
            </Box>
          ) : (
            <Button hotkey="c" key="call" label="Call" onPress={press('call')} />
          )}
        </Box>
      </Box>
    );
  });
};

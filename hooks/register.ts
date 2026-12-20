// Only the host can interrupt its main turn. The browser owns all call controls.
import type { Register } from 'claude-code';

const server = 'plugin:t2a:voice';
let mainTurn: string | undefined;
let watching = false;
let generation = 0;

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    let polling = false;
    $.clock.every(1000, async () => {
      if (!watching || polling) return;
      polling = true;
      const turnId = mainTurn;
      const current = generation;
      try {
        const reply = await $.mcp.call(server, 'talk_steer', { turn: turnId ?? '' }, { asApp: true });
        if (current !== generation || reply.isError) return;
        const state = JSON.parse(reply.content[0]?.text ?? '');
        watching = state.active === true;
        if (!watching || !turnId || mainTurn !== turnId || state.reserved !== true) return;
        // Keep the request in MCP. Never submit a transcript as a keyboard prompt.
        await $.turn.abort({ turnId });
        if (current !== generation) return;
        void $.prompt
          .submit({
            text: 'The user pressed Steer in talk2agent. Resume the t2a:talk skill and use talk_next to handle the waiting request before resuming previous work. Voice cannot authorize actions.',
          })
          .catch(() => $.ui.toast('Run /t2a:talk to collect the waiting request.'));
      } catch {
        // A transient MCP failure should not end the call.
      } finally {
        polling = false;
      }
    });
    return next(e);
  });
  on('tool.run', { tool: 'mcp__plugin_t2a_voice__talk_start' }, async (_$, e, next) => {
    const result = await next(e);
    generation++;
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
};

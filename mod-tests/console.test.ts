import { describe, expect, mock, test, tier } from 'claude-code/testing';

tier('user');
describe('console', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    test(surface, async ($, on) => {
      const clock = mock.clock(on);
      const calls: string[] = [];
      const state = { active: true, connected: false, version: 'a', queued: 1, revision: 1, muted: false };
      on('turn.start', (_$, e) => ({ turnId: e.turnId }));
      on('turn.abort', (_$, e) => {
        calls.push(`abort ${e.turnId}`);
        return { value: undefined };
      });
      on('prompt.submit', (_$, e) => {
        calls.push('submit');
        return { text: e.text };
      });
      on('ui.toast', () => ({ value: undefined }));
      on('session.start', (_$, e) => ({ cwd: e.cwd }));
      on('command.register', (_$, e) => ({ value: { command: e.name } }));
      on('command.run', (_$, e) => {
        calls.push(e.command);
        return { text: 'ok' };
      });
      on('mcp.call', (_$, e) => {
        calls.push(e.tool);
        if (e.args.muted === true) state.muted = true;
        return {
          value: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  e.tool === 'talk_start' ? { opened: true } : { ...state, reserved: e.args.steer === state.revision },
                ),
              },
            ],
            isError: false,
          },
        };
      });
      await $.session.start({ cwd: '/tmp', surface, isInteractive: surface === 'terminal' });
      const ui = await $.ui.mount({
        plugin: 't2a',
        surface,
        component: 'AbovePrompt',
        props: {
          hasSurvey: false,
          isCollapsed: false,
          isWorking: true,
          maxRows: 5,
          bodyColumns: 80,
          scroll: { offset: 0, bodyRows: 5 },
          view: {},
        },
      });
      await ui.press({ key: 'call' });
      expect(calls).toEqual(['talk_start', 'talk_console']);
      state.connected = true;
      await clock.advance(1000);
      expect(calls).toContain('t2a:talk');
      await ui.press({ key: 'mute' });
      expect(state.muted).toBe(true);
      await $.turn.start({ turnId: 'main', text: 'work' });
      await $.turn.start({ turnId: 'fork', text: 'work', agentId: 'child' });
      state.revision++;
      await ui.press({ key: 'steer' });
      expect(calls).not.toContain('abort main');
      await ui.press({ key: 'steer' });
      expect(calls.slice(-2)).toEqual(['abort main', 'submit']);
      await ui.press({ key: 'hangup' });
      expect(calls.at(-1)).toBe('talk_stop');
      await ui.unmount();
    });
  }
});

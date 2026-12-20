import { describe, expect, mock, test, tier } from 'claude-code/testing';

tier('user');
describe('browser steering', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    test(surface, async ($, on) => {
      const clock = mock.clock(on);
      const calls: string[] = [];
      let reserved = false;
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
      on('tool.run', () => ({ result: {} }));
      on('mcp.call', (_$, e) => {
        calls.push(`${e.tool} ${e.args.turn}`);
        return {
          value: { content: [{ type: 'text', text: JSON.stringify({ active: true, reserved }) }], isError: false },
        };
      });
      await $.session.start({ cwd: '/tmp', surface, isInteractive: surface === 'terminal' });
      await clock.advance(1000);
      expect(calls).toEqual([]);
      await $.tool.run({ tool: 'mcp__plugin_t2a_voice__talk_start', tool_use_id: 'start' });
      await $.turn.start({ turnId: 'main', text: 'work' });
      await $.turn.start({ turnId: 'child', text: 'work', agentId: 'child' });
      await clock.advance(1000);
      expect(calls).toEqual(['talk_steer main']);
      reserved = true;
      await clock.advance(1000);
      expect(calls.slice(-2)).toEqual(['abort main', 'submit']);
    });
  }
});

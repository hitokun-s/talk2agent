import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

/** Runs the bundled file the way Claude Code does. */
describe('the built plugin', () => {
  let client: Client;
  let url: URL;
  const logDir = mkdtempSync(join(tmpdir(), 't2a-log-'));
  const log = join(logDir, 'talk.log');
  const call = async (name: string, args = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(r.content[0]!.text);
  };
  const open = (path: string, headers = {}) =>
    new Promise<any>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${url.port}${path}`, { headers });
      ws.once('message', (m) => resolve([ws, JSON.parse(String(m))]));
      ws.once('error', reject);
    });

  beforeAll(async () => {
    execFileSync('node', ['scripts/build.mjs']);
    client = new Client({ name: 'test', version: '0' });
    await client.connect(
      new StdioClientTransport({
        command: 'node',
        args: ['dist/server.mjs'],
        env: {
          PATH: process.env.PATH!,
          T2A_OPEN_BROWSER: '0',
          T2A_PORT: '18890',
          OPENAI_API_KEY: 'test',
          T2A_LOG: log,
        },
      }),
    );
  });
  afterAll(async () => {
    await client.close();
    rmSync(logDir, { recursive: true, force: true });
  });

  it('offers the tools the skill names', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'talk_start',
      'talk_next',
      'talk_progress',
      'talk_reply',
      'talk_stop',
      'talk_steer',
      'talk_hook',
    ]);
  });

  it('serves the page only to this machine, and the socket only with the token', async () => {
    const started = await call('talk_start');
    expect(started.opened).toBe(false);
    url = new URL(started.url);
    const at = `http://127.0.0.1:${url.port}`;
    expect(await (await fetch(at)).text()).toContain('talk2agent');
    expect((await fetch(`${at}/worklet.js`)).status).toBe(200);
    await expect(open('/ws?t=wrong')).rejects.toThrow('403');
    await expect(open(`/ws${url.search}`, { Origin: 'https://evil.example' })).rejects.toThrow('403');
    await expect(open(`/ws${url.search}`, { Host: 'evil.example' })).rejects.toThrow('403');
    const [ws, hello] = await open(`/ws${url.search}`);
    expect(hello.voices).toMatchObject([
      { id: 'gpt-live', unavailable: null },
      { id: 'fish-live', unavailable: 'needs a Fish Audio API key' },
    ]);
    ws.close();
    // The log says how far a call got, and never repeats what the page's token was.
    expect(started.log).toBe(log);
    const written = readFileSync(log, 'utf8');
    expect(written).toContain('"event":"page.open"');
    expect(written).not.toContain(url.searchParams.get('t')!);
  });

  it('carries a request from the page to the agent', async () => {
    const [ws] = await open(`/ws${url.search}`);
    const next = call('talk_next');
    ws.send(JSON.stringify({ type: 'typed', text: 'README.md' }));
    expect(await next).toMatchObject({ status: 'task', task: { source: 'typed', request: 'README.md' } });
    expect(await call('talk_reply', { task_id: 'typed_1', text: 'ok' })).toMatchObject({
      note: expect.stringContaining('hung up'),
    });
    ws.close();
  });

  it('answers and waits for the next request in one call', async () => {
    const [ws] = await open(`/ws${url.search}`);
    const first = call('talk_next');
    ws.send(JSON.stringify({ type: 'typed', text: 'one' }));
    const { task } = await first;
    const replied = call('talk_reply', { task_id: task.task_id, text: 'done', then_wait: true });
    await new Promise((r) => setTimeout(r, 100));
    ws.send(JSON.stringify({ type: 'typed', text: 'two' }));
    const out = await replied;
    expect(out).toMatchObject({ ok: true, status: 'task', task: { source: 'typed', request: 'two' } });
    expect(out.next).toBeUndefined();
    expect(await call('talk_reply', { task_id: out.task.task_id, text: 'done too' })).toMatchObject({ ok: true });
    ws.close();
  });

  it('passes on what was said during work, to the main agent only', async () => {
    const [ws] = await open(`/ws${url.search}`);
    ws.send(JSON.stringify({ type: 'typed', text: 'stop that' }));
    await new Promise((r) => setTimeout(r, 100));
    expect(await call('talk_hook', { event: 'PostToolBatch', agent_id: 'agent-1' })).toEqual({});
    expect(await call('talk_progress', { task_id: 'x', text: 'busy' })).toEqual({ ok: true });
    const out = await call('talk_hook', { event: 'PostToolBatch', agent_id: '' });
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolBatch');
    expect(out.hookSpecificOutput.additionalContext).toContain('stop that');
    expect(await call('talk_hook', { event: 'PostToolBatch' })).toEqual({});
    ws.close();
  });

  it('takes a key from a .env file the agent names, without a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 't2a-'));
    const bare = new Client({ name: 'test', version: '0' });
    await bare.connect(
      new StdioClientTransport({
        command: 'node',
        args: ['dist/server.mjs'],
        env: {
          PATH: process.env.PATH!,
          T2A_OPEN_BROWSER: '0',
          T2A_PORT: '18990',
          T2A_ENV_FILE: join(dir, 'missing'),
          T2A_LOG: '0',
        },
      }),
    );
    const start = async (args = {}) => {
      const r = (await bare.callTool({ name: 'talk_start', arguments: args })) as { content: { text: string }[] };
      return JSON.parse(r.content[0]!.text);
    };
    try {
      // A broken T2A_ENV_FILE is reported, and does not keep the program from starting.
      expect(await start()).toMatchObject({ status: 'not configured', reason: expect.stringContaining('cannot read') });
      writeFileSync(join(dir, 'missing'), '');
      const none = await start();
      expect(none).toMatchObject({
        status: 'not configured',
        reason: expect.stringContaining('needs an OpenAI API key'),
      });
      expect(none.key_names).toContain('OPENAI_API_KEY');
      expect(await start({ env_file: join(dir, 'nope') })).toMatchObject({
        status: 'not configured',
        reason: expect.stringContaining('ENOENT'),
      });
      writeFileSync(join(dir, '.env'), 'export OPENAI_API_KEY="from-file"\n');
      const ok = await start({ env_file: join(dir, '.env') });
      expect(ok).toMatchObject({ opened: false, keys_from: join(dir, '.env') });
      expect(JSON.stringify(ok)).not.toContain('from-file');
      // The file is remembered for the session.
      expect(await start()).toMatchObject({ keys_from: join(dir, '.env') });
    } finally {
      await bare.close();
      rmSync(dir, { recursive: true });
    }
  });

  it('requires a fresh click for the current turn and queue', async () => {
    const tool = (await client.listTools()).tools.find((t) => t.name === 'talk_steer');
    expect(tool?._meta?.ui).toEqual({ visibility: ['app'] });
    const [ws] = await open(`/ws${url.search}`);
    const offers: string[] = [];
    ws.on('message', (raw: Buffer) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'steer' && m.token) offers.push(m.token);
    });
    const poll = (turn: string) => call('talk_steer', { turn });
    const click = (token: string) => ws.send(JSON.stringify({ type: 'steer', token }));
    try {
      expect(await call('talk_hook', { event: 'PermissionRequest' })).toEqual({});
      ws.send(JSON.stringify({ type: 'typed', text: 'new' }));
      await vi.waitFor(async () => {
        await poll('one');
        expect(offers).toHaveLength(1);
      });
      click(offers[0]!);
      expect(await poll('two')).toMatchObject({ reserved: false });
      await vi.waitFor(() => expect(offers).toHaveLength(2));
      click(offers[0]!);
      expect(await poll('two')).toMatchObject({ reserved: false });
      click(offers[1]!);
      await vi.waitFor(async () => expect(await poll('two')).toMatchObject({ reserved: true }));
      expect(await poll('two')).toMatchObject({ reserved: false });
      expect(await call('talk_hook', { event: 'Stop' })).toEqual({});
      expect(await call('talk_next')).toMatchObject({ task: { request: 'new' } });
    } finally {
      ws.close();
    }
  });

  it('ends pending and subsequent waits from the browser until restarted', async () => {
    const [ws] = await open(`/ws${url.search}`);
    const next = call('talk_next');
    ws.send(JSON.stringify({ type: 'end' }));
    expect(await next).toMatchObject({ status: 'stopped' });
    expect(await call('talk_next', { timeout_s: 1 })).toMatchObject({ status: 'stopped' });
    await call('talk_start');
  });

  it('ends the wait when asked to', async () => {
    expect(await call('talk_next', { timeout_s: 1 })).toMatchObject({ status: 'timeout' });
    const next = call('talk_next');
    await new Promise((r) => setTimeout(r, 100));
    await call('talk_stop');
    expect(await next).toMatchObject({ status: 'stopped' });
  });
});

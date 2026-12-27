import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { log } from './log.js';
import { languageName } from './prompt.js';
import type { Llm, Message } from './voices/llm.js';
import type { Line } from './voices/types.js';

/**
 * The fast front. Every request goes to the agent, which can do anything and takes seconds even
 * for a lookup. At the same moment a small model gets the request with a few read-only tools. When
 * one of them shows the answer, the user hears it at once; otherwise the small model passes, which
 * costs nothing, because the agent is already at work. The agent sees what the front said and
 * corrects it if it was wrong.
 */

/** A tool the front may call. `name` is what the model sees. */
export interface FrontTool {
  name: string;
  description: string;
  parameters: unknown;
  call(args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
}

export interface FrontRequest {
  /** The end of the conversation, oldest first. The request is in its last lines. */
  lines: Line[];
  /** BCP-47 primary tag of the call. */
  language: string;
}

export interface FrontOutcome {
  /** What to tell the user, or nothing when the front leaves it to the agent. */
  text?: string;
  /** Why it passed, for the log. */
  why?: string;
  calls: number;
}

/** How many times the model may look something up for one request. */
const MAX_ROUNDS = 3;
/** A tool result longer than this is cut: the front is for short answers. */
const MAX_RESULT_CHARS = 8000;
const PASS = 'pass';
const RETRY_AFTER_MS = 60_000;

export class FrontDesk {
  constructor(
    private readonly llm: Llm,
    private readonly tools: () => Promise<FrontTool[]>,
    /** How to use the tools, in the project's own words. */
    private readonly notes: () => string,
  ) {}

  async answer(request: FrontRequest, signal: AbortSignal): Promise<FrontOutcome> {
    const tools = await this.tools();
    if (!tools.length) return { why: 'no tools', calls: 0 };
    const messages: Message[] = [
      { role: 'system', content: instructions(request.language, this.notes()) },
      { role: 'user', content: transcript(request.lines) },
    ];
    const offered = [
      ...tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
      {
        type: 'function',
        function: {
          name: PASS,
          description: 'Leave this request to the agent. Call it whenever you cannot give the complete answer.',
          parameters: { type: 'object', properties: {} },
        },
      },
    ];
    let calls = 0;
    let grounded = false;
    for (let round = 0; round <= MAX_ROUNDS; round++) {
      let text = '';
      const wanted = await this.llm({ messages, tools: offered, signal, onText: (d) => (text += d) });
      if (!wanted.length) {
        // An answer that no tool result stands behind is a guess.
        if (!grounded) return { why: 'answered without looking', calls };
        return text.trim() ? { text: text.trim(), calls } : { why: 'said nothing', calls };
      }
      if (wanted.some((c) => c.function.name === PASS)) return { why: 'passed', calls };
      if (round === MAX_ROUNDS) break;
      messages.push({ role: 'assistant', content: text || null, tool_calls: wanted });
      for (const call of wanted) {
        const tool = tools.find((t) => t.name === call.function.name);
        let result: string;
        try {
          if (!tool) throw new Error(`There is no tool ${call.function.name}.`);
          calls++;
          result = await tool.call(JSON.parse(call.function.arguments || '{}'), signal);
          grounded = true;
        } catch (e) {
          if (signal.aborted) throw e;
          result = `The call failed: ${(e as Error).message}`;
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content:
            result.length > MAX_RESULT_CHARS
              ? `${result.slice(0, MAX_RESULT_CHARS)}\n… (cut: too long. Narrow the call, or pass.)`
              : result,
        });
      }
    }
    return { why: 'too many lookups', calls };
  }
}

function instructions(language: string, notes: string): string {
  return `You are the fast path of a voice assistant for a coding agent. Whatever the user asks also goes, at this same moment, to the agent itself, which can do anything but needs several seconds. You have a few tools that only look things up.

When one or two tool calls show the complete answer, give it. Otherwise call ${PASS}: the agent then answers as it would have anyway, so passing costs nothing, and a wrong answer costs the user's trust.

Call ${PASS} when:
- The request is to do, change, write, start or stop anything. You only look things up; never use a tool in a way that changes something.
- It refers to earlier work or talk that you cannot see, or it is not clear what is meant.
- It asks for an opinion, a plan, an explanation, or anything a tool result does not state.
- A tool fails, or its result does not show the answer.
- The last thing said is not a request at all.

When you answer: ${languageName(language)}, for the ear, the answer first, one to three short sentences. No Markdown, code, paths or ids unless asked for. Say only what the tool result shows; add nothing from your own knowledge.${notes ? `\n\nHow to use the tools here:\n${notes}` : ''}`;
}

function transcript(lines: Line[]): string {
  const said = lines.map((l) => `${l.role === 'user' ? 'User' : 'Voice'}: ${l.text.trim()}`).join('\n');
  return `The conversation so far, from speech recognition, so expect misheard names. The request is at the end.\n${said}`;
}

// ---- tools from MCP servers ----

interface ServerSpec {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** The tools of this server the front may use. Without it, all of them. */
  tools?: string[];
}

export interface FrontFile {
  mcpServers: Record<string, ServerSpec>;
  /** A text file that says how to use the tools, such as a skill of the project. */
  notes?: string;
}

/** Reads the front's own list of servers. It has the shape of `.mcp.json`, so an entry can be copied over. */
export function readFrontFile(path: string): { file: FrontFile; notes: string } {
  const file = JSON.parse(readFileSync(path, 'utf8')) as FrontFile;
  if (!file.mcpServers || typeof file.mcpServers !== 'object') throw new Error(`${path} has no mcpServers`);
  let notes = '';
  if (file.notes) notes = readFileSync(resolve(dirname(path), file.notes), 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '');
  return { file, notes: notes.trim() };
}

/**
 * Starts the servers on first use and keeps them. They are the front's own processes, apart from
 * the ones Claude Code runs, so that the front can be given a read-only mode of a server.
 */
export class McpTools {
  private started?: Promise<FrontTool[]>;
  private failedAt = Number.NEGATIVE_INFINITY;
  private readonly clients: Client[] = [];

  constructor(
    private readonly file: FrontFile,
    private readonly cwd: string,
  ) {}

  list(): Promise<FrontTool[]> {
    // A server that does not start is not tried again with every sentence.
    if (!this.started && Date.now() - this.failedAt < RETRY_AFTER_MS) return Promise.resolve([]);
    this.started ??= this.start().catch((e) => {
      log('front.tools_failed', { message: (e as Error).message });
      this.close();
      this.failedAt = Date.now();
      return [];
    });
    return this.started;
  }

  close() {
    for (const client of this.clients.splice(0)) void client.close().catch(() => {});
    this.started = undefined;
  }

  private async start(): Promise<FrontTool[]> {
    const tools: FrontTool[] = [];
    for (const [server, spec] of Object.entries(this.file.mcpServers)) {
      const client = new Client({ name: 'talk2agent-front', version: '1' });
      this.clients.push(client);
      await client.connect(
        new StdioClientTransport({
          command: spec.command,
          args: spec.args ?? [],
          // Not this process's own environment: it holds the keys of the voice providers.
          env: { ...getDefaultEnvironment(), ...spec.env },
          cwd: this.cwd,
          stderr: 'ignore',
        }),
      );
      const listed = await client.listTools();
      for (const tool of listed.tools) {
        if (spec.tools && !spec.tools.includes(tool.name)) continue;
        tools.push({
          name: `${server}__${tool.name}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64),
          description: tool.description ?? '',
          parameters: tool.inputSchema,
          call: async (args, signal) => {
            const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { signal });
            const text = (result.content as { type: string; text?: string }[])
              .map((c) => (c.type === 'text' ? (c.text ?? '') : `[${c.type}]`))
              .join('\n');
            if (result.isError) throw new Error(text || 'the tool reported an error');
            return text;
          },
        });
      }
    }
    log('front.tools', { servers: this.clients.length, tools: tools.length });
    return tools;
  }
}

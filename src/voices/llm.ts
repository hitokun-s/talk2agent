import type { Config } from '../config.js';
import { reason } from '../text.js';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface Turn {
  messages: Message[];
  tools?: unknown[];
  signal: AbortSignal;
  onText(delta: string): void;
}

/** Runs one model turn: streams its text and returns the tools it wants to call. */
export type Llm = (turn: Turn) => Promise<ToolCall[]>;

/** Any server that speaks the OpenAI Chat Completions protocol. */
export function chatCompletions(config: Config): Llm {
  return async ({ messages, tools, signal, onText }) => {
    const res = await fetch(`${config.llmBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.llmKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.llmModel,
        messages,
        stream: true,
        ...(tools ? { tools } : {}),
        ...(config.llmEffort ? { reasoning_effort: config.llmEffort } : {}),
      }),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(
        `${config.llmModel} at ${new URL(config.llmBaseUrl).host}, which writes the words for this voice, failed (HTTP ${res.status}): ${await reason(res)}`,
      );
    }
    const calls: ToolCall[] = [];
    for await (const data of sse(res.body)) {
      if (data === '[DONE]') break;
      const delta = JSON.parse(data).choices?.[0]?.delta;
      if (delta?.content) onText(delta.content);
      for (const part of delta?.tool_calls ?? []) {
        const at = part.index ?? 0;
        calls[at] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
        const call = calls[at];
        if (part.id) call.id = part.id;
        if (part.function?.name) call.function.name = part.function.name;
        call.function.arguments += part.function?.arguments ?? '';
      }
    }
    return calls.filter(Boolean);
  };
}

async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop()!;
    for (const line of lines) if (line.startsWith('data:')) yield line.slice(5).trim();
  }
}

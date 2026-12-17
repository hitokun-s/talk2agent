/**
 * Rough token count that errs on the high side. GPT-Live rejects appends over 500 tokens, and
 * shipping a tokenizer for that one limit is not worth it.
 */
export function estimateTokens(text: string): number {
  let n = 0;
  for (const ch of text) n += ch.codePointAt(0)! < 0x2e80 ? 0.34 : 1.2;
  return Math.ceil(n);
}

/** Splits at sentence ends where possible, so that each piece makes sense on its own. */
export function splitForSpeech(text: string, maxTokens = 400): string[] {
  const out: string[] = [];
  let cur = '';
  const push = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = '';
  };
  for (const sentence of text.match(/[^。．.!?！？\n]*[。．.!?！？\n]+|[^。．.!?！？\n]+$/g) ?? []) {
    if (estimateTokens(cur + sentence) > maxTokens) push();
    if (estimateTokens(sentence) <= maxTokens) {
      cur += sentence;
      continue;
    }
    for (const ch of sentence) {
      if (estimateTokens(cur + ch) > maxTokens) push();
      cur += ch;
    }
  }
  push();
  return out;
}

/** The readable part of an HTTP error body. */
export async function reason(res: Response): Promise<string> {
  const text = await res.text();
  try {
    return JSON.parse(text).error?.message ?? text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

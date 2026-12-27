import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type Pace, toPace } from './prompt.js';

/** Everything is optional: a missing key only makes the voices that need it unavailable. */
export interface Config {
  openaiKey?: string;
  fishKey?: string;
  llmKey?: string;
  llmBaseUrl: string;
  llmModel: string;
  /** Sent as `reasoning_effort`. Undefined leaves it out, for servers that reject the field. */
  llmEffort?: string;
  gptLiveModel: string;
  gptLiveVoice?: string;
  fishVoice?: string;
  defaultVoice?: string;
  /** A Discord bot to talk through, from a phone or anywhere else. Without a token there is none. */
  discordToken?: string;
  /** The one Discord user the bot listens to. Defaults to whoever owns the bot. */
  discordUser?: string;
  /** For calls that start without the page, where nobody picks a language: BCP-47 primary tag. */
  language: string;
  pace: Pace;
  port: number;
  openBrowser: boolean;
  /** Through Discord with GPT-Live: whether talking over the voice cuts what it was about to say. */
  bargeIn: boolean;
  /** `T2A_FRONT`: the file that lists what the fast front may look things up with, set by the user. */
  front?: string;
  /** The file a project keeps for the fast front. It starts programs, so it is only used after the user agreed. */
  frontOffer?: string;
  /** Where the front's servers are started: the project the agent works in. */
  projectDir: string;
  /** Hang up after this much silence, so that a forgotten tab stops costing money. */
  idleMinutes: number;
}

const OPENAI_BASE = 'https://api.openai.com/v1';

/** The names a key can have, in the environment or in a `.env` file. */
export const KEY_NAMES = ['OPENAI_API_KEY', 'FISH_API_KEY', 'FISH_AUDIO_API_KEY', 'T2A_LLM_API_KEY'];
/** Not needed to talk through the page, so not asked for there. Read from the same files. */
export const DISCORD_KEY_NAMES = ['T2A_DISCORD_TOKEN', 'DISCORD_BOT_TOKEN'];

/**
 * The environment wins over files. `envFile` is a file the user agreed to after Claude Code had
 * started, so it wins over `T2A_ENV_FILE`. Throws when a file cannot be read.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, envFile?: string): Config {
  const file = {
    ...(value(env.T2A_ENV_FILE) ? readEnvFile(env.T2A_ENV_FILE!) : {}),
    ...(envFile ? readEnvFile(envFile) : {}),
  };
  const get = (...names: string[]) => {
    for (const n of names) {
      const v = value(env[n]) ?? value(file[n]);
      if (v) return v;
    }
    return undefined;
  };

  const openaiKey = get('T2A_OPENAI_API_KEY', 'OPENAI_API_KEY');
  const llmBaseUrl = (get('T2A_LLM_BASE_URL') ?? OPENAI_BASE).replace(/\/+$/, '');
  const onOpenAI = llmBaseUrl === OPENAI_BASE;
  const discordToken = get('T2A_DISCORD_TOKEN', 'DISCORD_BOT_TOKEN');
  const open = get('T2A_OPEN_BROWSER');
  return {
    openaiKey,
    fishKey: get('T2A_FISH_API_KEY', 'FISH_API_KEY', 'FISH_AUDIO_API_KEY'),
    // The OpenAI key is never sent to another provider's server.
    llmKey: get('T2A_LLM_API_KEY') ?? (onOpenAI ? openaiKey : undefined),
    llmBaseUrl,
    llmModel: get('T2A_LLM_MODEL') ?? 'gpt-6-luna',
    // gpt-6-luna supports tools in Chat Completions only with reasoning off.
    llmEffort: get('T2A_LLM_EFFORT') ?? (onOpenAI ? 'none' : undefined),
    gptLiveModel: get('T2A_GPT_LIVE_MODEL') ?? 'gpt-live-1.1',
    gptLiveVoice: get('T2A_GPT_LIVE_VOICE'),
    fishVoice: get('T2A_FISH_VOICE'),
    defaultVoice: get('T2A_VOICE'),
    discordToken,
    discordUser: get('T2A_DISCORD_USER'),
    language: /^[a-z]{2,3}$/.test(get('T2A_LANGUAGE') ?? '') ? get('T2A_LANGUAGE')! : systemLanguage(env),
    pace: toPace(get('T2A_PACE')),
    port: number(get('T2A_PORT'), 8890),
    // Who set up Discord talks from there: a tab that opens on every start is in their way.
    openBrowser: open ? open !== '0' : !discordToken,
    bargeIn: get('T2A_BARGE_IN') !== '0',
    ...frontFiles(get('T2A_FRONT'), env),
    projectDir: projectDir(env),
    idleMinutes: number(get('T2A_IDLE_MINUTES'), 10),
  };
}

function projectDir(env: NodeJS.ProcessEnv): string {
  return value(env.CLAUDE_PROJECT_DIR) ?? process.cwd();
}

/**
 * `T2A_FRONT` is the user's own word, so that file is used if it is there. A file that merely lies
 * in the project is not: a repository must not start programs by being talked to. `0` turns it off.
 */
function frontFiles(set: string | undefined, env: NodeJS.ProcessEnv): Pick<Config, 'front' | 'frontOffer'> {
  if (set === '0') return {};
  const root = projectDir(env);
  if (set) {
    const named = resolve(root, set);
    return existsSync(named) ? { front: named } : {};
  }
  const kept = resolve(root, '.claude/t2a-front.json');
  return existsSync(kept) ? { frontOffer: kept } : {};
}

/** The language of the machine, as far as its locale tells. */
function systemLanguage(env: NodeJS.ProcessEnv): string {
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || '';
  return /^[a-z]{2,3}(?=[_.-]|$)/.exec(locale)?.[0] ?? 'en';
}

/** Claude Code may leave `${user_config.x}` in place when the user skipped an option. */
function value(v: string | undefined): string | undefined {
  const s = v?.trim();
  return s && !s.startsWith('${') ? s : undefined;
}

function number(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? n : fallback;
}

function readEnvFile(path: string): Record<string, string> {
  try {
    return parseEnvFile(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`cannot read ${path} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
  }
}

function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

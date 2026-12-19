// Claude Code and Vitest both discover *.test.ts. Stage just the mod and its own tests.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 't2a-controls-'));
try {
  for (const path of ['.claude-plugin/plugin.json', 'hooks', 'types', 'mod-tests']) {
    cpSync(path, join(dir, path), { recursive: true });
  }
  execFileSync('claude', ['plugin', 'test', dir], { stdio: 'inherit' });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

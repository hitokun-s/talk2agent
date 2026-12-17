import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** Opens the page where the user can see it. Returns false when they have to do it themselves. */
export function openBrowser(url: string): boolean {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return false;
  const command = opener(url);
  if (!command) return false;
  try {
    const child = spawn(command[0]!, command.slice(1), { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function opener(url: string): string[] | null {
  if (process.platform === 'darwin') return ['open', url];
  if (process.platform === 'win32') return ['rundll32.exe', 'url.dll,FileProtocolHandler', url];
  if (isWsl()) return ['/mnt/c/Windows/System32/rundll32.exe', 'url.dll,FileProtocolHandler', url];
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return ['xdg-open', url];
  return null;
}

function isWsl(): boolean {
  try {
    return /microsoft/i.test(readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

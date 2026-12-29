/** Resolve plugin state in the same home as the running DSH instance.
 * Explicit test/operator override wins; never fall back to another home's data.
 */
import os from 'node:os';
import path from 'node:path';

function resolveHome(value, home) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return null;
  if (input === '~') return path.resolve(home);
  if (input.startsWith('~/') || (process.platform === 'win32' && input.startsWith('~\\'))) {
    return path.resolve(path.join(home, input.slice(2)));
  }
  return path.resolve(input);
}

export function stateDir(env = process.env, home = os.homedir()) {
  return resolveHome(env.IMA_GUIDE_STATE_DIR, home)
    ?? resolveHome(env.DSH_HOME, home)
    ?? path.join(home, '.dsh');
}

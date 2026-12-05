import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { resolveEffectiveHomeDir } from './core.js';

export interface EphemeralNetrcOptions {
  token?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export interface EphemeralNetrcHandle {
  envOverrides: Record<string, string>;
  cleanup: () => void;
}

const UNSAFE_NETRC_TOKEN_RE = /[\s\x00-\x1f\x7f"']/;

export function netrcContainsMachine(content: string, host: string): boolean {
  const target = host.toLowerCase();
  const withoutComments = content
    .split(/\r?\n/)
    .map((line) => line.replace(/(?:^|\s)#.*$/, ''))
    .join(' ');
  const tokens = withoutComments.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i].toLowerCase() === 'machine' && tokens[i + 1].toLowerCase() === target) {
      return true;
    }
  }
  return false;
}

export function prepareEphemeralGitHubNetrc(
  options: EphemeralNetrcOptions,
): EphemeralNetrcHandle {
  const noop: EphemeralNetrcHandle = { envOverrides: {}, cleanup: () => {} };
  const token = (options.token ?? '').trim();
  if (!token || UNSAFE_NETRC_TOKEN_RE.test(token)) {
    return noop;
  }

  const env = options.env ?? process.env;
  if ((env.PBNETRC ?? '').trim() !== '') {
    // Respect explicit user-configured PBNETRC without overriding.
    return noop;
  }

  const rawServerUrl = (env.GITHUB_SERVER_URL ?? 'https://github.com').trim();
  let parsedServer: URL;
  try {
    parsedServer = new URL(rawServerUrl);
  } catch {
    return noop;
  }
  if (parsedServer.protocol !== 'https:') {
    // Never inject credentials for cleartext HTTP servers.
    return noop;
  }
  const host = parsedServer.hostname.toLowerCase();
  if (!host || UNSAFE_NETRC_TOKEN_RE.test(host)) {
    return noop;
  }

  const homeDir = resolveEffectiveHomeDir(env, options.homeDir);
  const candidates = [path.join(homeDir, '.netrc'), path.join(homeDir, '_netrc')];
  let existingNetrc = '';
  for (const cand of candidates) {
    try {
      existingNetrc = fs.readFileSync(cand, 'utf8');
      break;
    } catch {
      // Ignore missing user netrc.
    }
  }

  if (existingNetrc && netrcContainsMachine(existingNetrc, host)) {
    return noop;
  }

  const tempBase = env.RUNNER_TEMP || os.tmpdir();
  const tempDir = fs.mkdtempSync(path.join(tempBase, 'pb-netrc-'));
  try {
    if ((options.platform ?? process.platform) !== 'win32') {
      fs.chmodSync(tempDir, 0o700);
    }
    const netrcPath = path.join(tempDir, '.netrc');
    const entry = `machine ${host} login x-access-token password ${token}\n`;
    const combined = existingNetrc ? `${entry}\n${existingNetrc}` : entry;
    fs.writeFileSync(netrcPath, combined, { encoding: 'utf8', mode: 0o600 });
    if ((options.platform ?? process.platform) !== 'win32') {
      fs.chmodSync(netrcPath, 0o600);
    }
    return {
      envOverrides: { PBNETRC: netrcPath },
      cleanup: () => {
        fs.rmSync(tempDir, { recursive: true, force: true });
      },
    };
  } catch {
    fs.rmSync(tempDir, { recursive: true, force: true });
    return noop;
  }
}

import * as cache from '@actions/cache';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  exportVariable,
  getState,
  info,
  notice,
  resolveEffectiveHomeDir,
  saveState,
} from './core.js';

export const STATE_CACHE_PATH = 'PB_CACHE_PATH';
export const STATE_CACHE_PRIMARY_KEY = 'PB_CACHE_PRIMARY_KEY';
export const STATE_CACHE_MATCHED_KEY = 'PB_CACHE_MATCHED_KEY';

const HASHED_FILENAMES = new Set(['pb.lock', 'pb.yaml', 'pb.work']);
const SKIPPED_DIRS = new Set(['.git', 'node_modules', 'vendor']);

export interface CacheKeyResult {
  primaryKey: string;
  restoreKeys: string[];
  fileCount: number;
}

export interface RestorePbCacheOptions {
  enabled: boolean;
  workspaceDir: string;
  workingDir?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  homeDir?: string;
  logStream?: NodeJS.WritableStream;
  restoreImpl?: (
    paths: string[],
    primaryKey: string,
    restoreKeys?: string[],
  ) => Promise<string | undefined>;
}

export function resolveDefaultPbCacheDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
  workspaceDir?: string,
): string {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const explicit = (env.PBCACHE ?? '').trim();
  if (explicit !== '') {
    if (path.isAbsolute(explicit)) {
      return path.normalize(explicit);
    }
    if (pathMod.isAbsolute(explicit)) {
      return pathMod.normalize(explicit);
    }
    const base = workspaceDir || env.GITHUB_WORKSPACE || process.cwd();
    if (pathMod.isAbsolute(base)) {
      return pathMod.resolve(base, explicit);
    }
    return path.resolve(base, explicit);
  }
  const effectiveHome = resolveEffectiveHomeDir(env, homeDir);
  switch (platform) {
    case 'darwin':
      return pathMod.join(effectiveHome, 'Library', 'Caches', 'pb');
    case 'win32': {
      const localAppData = (env.LOCALAPPDATA ?? env.LocalAppData ?? '').trim();
      const base =
        localAppData !== '' ? localAppData : pathMod.join(effectiveHome, 'AppData', 'Local');
      return pathMod.join(base, 'pb');
    }
    default: {
      const xdg = (env.XDG_CACHE_HOME ?? '').trim();
      const base = xdg !== '' ? xdg : pathMod.join(effectiveHome, '.cache');
      return pathMod.join(base, 'pb');
    }
  }
}

export function computePbCacheKey(
  workspaceDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  extraConfigFile?: string,
): CacheKeyResult | undefined {
  const root = path.resolve(workspaceDir);
  if (!fs.existsSync(root)) {
    return undefined;
  }

  const byFullPath = new Map<string, { relPosix: string; fullPath: string }>();

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIPPED_DIRS.has(ent.name)) {
          walk(path.join(dir, ent.name));
        }
        continue;
      }
      if (ent.isFile() && HASHED_FILENAMES.has(ent.name)) {
        const fullPath = path.resolve(dir, ent.name);
        const relPosix = path.relative(root, fullPath).split(path.sep).join('/');
        byFullPath.set(fullPath, { relPosix, fullPath });
      }
    }
  };

  walk(root);

  if (extraConfigFile && extraConfigFile.trim() !== '') {
    const resolvedExtra = path.resolve(extraConfigFile);
    if (fs.existsSync(resolvedExtra) && fs.statSync(resolvedExtra).isFile()) {
      const relPosix = path.relative(root, resolvedExtra).split(path.sep).join('/');
      byFullPath.set(resolvedExtra, { relPosix, fullPath: resolvedExtra });
    }
  }

  const matchedFiles = Array.from(byFullPath.values());
  if (matchedFiles.length === 0) {
    return undefined;
  }

  matchedFiles.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));

  const hash = crypto.createHash('sha256');
  for (const item of matchedFiles) {
    const content = fs.readFileSync(item.fullPath);
    hash.update(`${item.relPosix}\0${content.byteLength}\0`, 'utf8');
    hash.update(content);
    hash.update('\n', 'utf8');
  }

  const prefix = `pb-cache-v1-${platform}-${arch}-`;
  return {
    primaryKey: `${prefix}${hash.digest('hex')}`,
    restoreKeys: [prefix],
    fileCount: matchedFiles.length,
  };
}

export function isCacheServiceAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.ACTIONS_RESULTS_URL || env.ACTIONS_CACHE_URL);
}

export async function configureAndRestorePbCache(
  options: RestorePbCacheOptions,
): Promise<{ cacheDir: string; cacheHit: boolean }> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const stream = options.logStream ?? process.stdout;

  const cacheDir = resolveDefaultPbCacheDir(
    platform,
    env,
    options.homeDir,
    options.workspaceDir,
  );
  exportVariable('PBCACHE', cacheDir, env);

  if (!options.enabled) {
    return { cacheDir, cacheHit: false };
  }

  const extraCfg =
    options.configPath && options.configPath.trim() !== ''
      ? path.resolve(options.workingDir || options.workspaceDir, options.configPath.trim())
      : undefined;

  const keyInfo = computePbCacheKey(options.workspaceDir, platform, arch, extraCfg);
  if (!keyInfo) {
    info(
      'No pb.lock, pb.yaml, or pb.work found in workspace; skipping PBCACHE restore/save.',
      stream,
    );
    return { cacheDir, cacheHit: false };
  }

  if (!options.restoreImpl && !isCacheServiceAvailable(env)) {
    info(
      'GitHub Actions Cache service is not configured in this environment; skipping PBCACHE restore.',
      stream,
    );
    return { cacheDir, cacheHit: false };
  }

  saveState(STATE_CACHE_PATH, cacheDir, env);
  saveState(STATE_CACHE_PRIMARY_KEY, keyInfo.primaryKey, env);

  try {
    const restoreFn = options.restoreImpl ?? cache.restoreCache;
    const matchedKey = await restoreFn([cacheDir], keyInfo.primaryKey, keyInfo.restoreKeys);
    if (matchedKey) {
      saveState(STATE_CACHE_MATCHED_KEY, matchedKey, env);
      const exact = matchedKey === keyInfo.primaryKey;
      info(`Restored PBCACHE from key "${matchedKey}" (exact=${exact})`, stream);
      return { cacheDir, cacheHit: exact };
    }
    info(`No existing PBCACHE entry matched "${keyInfo.primaryKey}"`, stream);
    return { cacheDir, cacheHit: false };
  } catch (err) {
    notice(`PBCACHE restore skipped: ${(err as Error).message}`, { title: 'pb-action cache' }, stream);
    return { cacheDir, cacheHit: false };
  }
}

export interface SavePbCacheOptions {
  env?: NodeJS.ProcessEnv;
  logStream?: NodeJS.WritableStream;
  saveImpl?: (paths: string[], key: string) => Promise<number>;
}

export async function savePbCacheFromState(options: SavePbCacheOptions = {}): Promise<boolean> {
  const env = options.env ?? process.env;
  const stream = options.logStream ?? process.stdout;

  const cachePath = getState(STATE_CACHE_PATH, env);
  const primaryKey = getState(STATE_CACHE_PRIMARY_KEY, env);
  const matchedKey = getState(STATE_CACHE_MATCHED_KEY, env);

  if (!cachePath || !primaryKey) {
    return false;
  }
  if (primaryKey === matchedKey) {
    info(`PBCACHE primary key "${primaryKey}" already up to date; skipping save.`, stream);
    return false;
  }
  if (!fs.existsSync(cachePath)) {
    info(`PBCACHE directory "${cachePath}" was not created; skipping save.`, stream);
    return false;
  }
  try {
    if (fs.readdirSync(cachePath).length === 0) {
      info(`PBCACHE directory "${cachePath}" is empty; skipping save.`, stream);
      return false;
    }
  } catch {
    return false;
  }

  if (!options.saveImpl && !isCacheServiceAvailable(env)) {
    return false;
  }

  try {
    const saveFn = options.saveImpl ?? cache.saveCache;
    await saveFn([cachePath], primaryKey);
    info(`Saved PBCACHE under key "${primaryKey}"`, stream);
    return true;
  } catch (err) {
    notice(`PBCACHE save skipped: ${(err as Error).message}`, { title: 'pb-action cache' }, stream);
    return false;
  }
}

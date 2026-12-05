import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { addPath, info } from './core.js';
import { execCommand } from './exec.js';

export interface PlatformTarget {
  pbOs: 'linux' | 'darwin' | 'windows';
  pbArch: 'amd64' | 'arm64';
  nodeArch: string;
  assetName: string;
  binName: string;
}

export interface InstallOptions {
  version: string;
  pbPathInput?: string;
  workspaceDir?: string;
  token?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  apiBaseUrl?: string;
  repository?: string;
  logStream?: NodeJS.WritableStream;
}

export interface InstalledPb {
  version: string;
  pbPath: string;
}

interface GitHubReleaseAsset {
  name: string;
  url: string;
  browser_download_url?: string;
}

interface GitHubRelease {
  tag_name: string;
  assets: GitHubReleaseAsset[];
}

const DEFAULT_RELEASE_API_URL = 'https://api.github.com';
const SEMVER_TAG_RE = /^v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const CHECKSUM_LINE_RE = /^([0-9a-fA-F]{64})\s+\*?([^\r\n]+)$/;
const MAX_REDIRECTS = 5;

export function mapPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformTarget {
  let pbOs: 'linux' | 'darwin' | 'windows';
  switch (platform) {
    case 'linux':
      pbOs = 'linux';
      break;
    case 'darwin':
      pbOs = 'darwin';
      break;
    case 'win32':
      pbOs = 'windows';
      break;
    default:
      throw new Error(`Unsupported runner OS "${platform}" (supported: linux, darwin, win32)`);
  }

  let pbArch: 'amd64' | 'arm64';
  switch (arch) {
    case 'x64':
      pbArch = 'amd64';
      break;
    case 'arm64':
      pbArch = 'arm64';
      break;
    default:
      throw new Error(`Unsupported runner architecture "${arch}" (supported: x64, arm64)`);
  }

  const ext = pbOs === 'windows' ? '.exe' : '';
  return {
    pbOs,
    pbArch,
    nodeArch: arch,
    assetName: `pb-${pbOs}-${pbArch}${ext}`,
    binName: `pb${ext}`,
  };
}

export function normalizeRequestedVersion(raw: string): { isLatest: boolean; tag: string } {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'latest') {
    return { isLatest: true, tag: 'latest' };
  }
  const match = SEMVER_TAG_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid pb version "${trimmed}" (expected "latest" or a SemVer tag such as "v0.14.1")`,
    );
  }
  const normalizedTag = trimmed.startsWith('v') ? trimmed : `v${match[1]}`;
  return { isLatest: false, tag: normalizedTag };
}

export function extractCleanSemver(tag: string): string {
  const match = SEMVER_TAG_RE.exec(tag.trim());
  if (!match) {
    throw new Error(`Refusing invalid or unsafe release tag "${tag}"`);
  }
  if (match[1].includes('..') || match[1].includes('/') || match[1].includes('\\')) {
    throw new Error(`Refusing unsafe release tag "${tag}"`);
  }
  return match[1];
}

export function parseChecksums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const match = CHECKSUM_LINE_RE.exec(line);
    if (!match) {
      throw new Error(`Malformed line in checksums.txt: ${JSON.stringify(rawLine)}`);
    }
    const digest = match[1].toLowerCase();
    const rawFile = match[2].trim().replace(/^\.\//, '');
    const fileName = path.posix.basename(rawFile.replace(/\\/g, '/'));
    const existing = map.get(fileName);
    if (existing !== undefined && existing !== digest) {
      throw new Error(`Conflicting SHA-256 checksums for "${fileName}" in checksums.txt`);
    }
    map.set(fileName, digest);
  }
  return map;
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function shouldAttachTokenToReleaseApi(
  apiBaseUrl: string,
  hasExplicitApiOverride: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (hasExplicitApiOverride) {
    return true;
  }
  const serverUrl = (env.GITHUB_SERVER_URL ?? 'https://github.com')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase();
  let parsedApi: URL;
  try {
    parsedApi = new URL(apiBaseUrl);
  } catch {
    return false;
  }
  if (parsedApi.origin.toLowerCase() === DEFAULT_RELEASE_API_URL) {
    return serverUrl === 'https://github.com';
  }
  const runnerApiUrl = (env.GITHUB_API_URL ?? '').trim();
  if (runnerApiUrl !== '') {
    try {
      return new URL(runnerApiUrl).origin.toLowerCase() === parsedApi.origin.toLowerCase();
    } catch {
      return false;
    }
  }
  return false;
}

export async function fetchWithGitHubAuth(
  initialUrl: string,
  token: string | undefined,
  accept: string,
): Promise<Buffer> {
  let currentUrl = initialUrl;
  const initialParsed = new URL(initialUrl);
  const initialOrigin = initialParsed.origin;
  let includeAuth = Boolean(token);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const curParsed = new URL(currentUrl);
    const headers: Record<string, string> = {
      Accept: accept,
      'User-Agent': 'greatliontech-pb-action',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (includeAuth && token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
    });

    if (
      res.status === 301 ||
      res.status === 302 ||
      res.status === 303 ||
      res.status === 307 ||
      res.status === 308
    ) {
      const location = res.headers.get('location');
      if (!location) {
        throw new Error(`HTTP ${res.status} from ${currentUrl} missing Location header`);
      }
      const nextUrl = new URL(location, currentUrl);
      if (curParsed.protocol === 'https:' && nextUrl.protocol !== 'https:') {
        throw new Error(
          `Refusing insecure HTTP redirect downgrade from ${currentUrl} to ${nextUrl.origin}`,
        );
      }
      if (nextUrl.origin !== initialOrigin) {
        // Strip GitHub Bearer token when redirected to external object storage.
        includeAuth = false;
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const detail = bodyText ? `: ${bodyText.slice(0, 300)}` : '';
      throw new Error(`HTTP ${res.status} ${res.statusText} fetching ${currentUrl}${detail}`);
    }

    const arrayBuf = await res.arrayBuffer();
    return Buffer.from(arrayBuf);
  }

  throw new Error(`Exceeded ${MAX_REDIRECTS} HTTP redirects fetching ${initialUrl}`);
}

function resolveToolCacheDir(
  env: NodeJS.ProcessEnv,
  semver: string,
  nodeArch: string,
): string {
  const root = env.RUNNER_TOOL_CACHE || path.join(env.RUNNER_TEMP || os.tmpdir(), 'pb-tool-cache');
  return path.join(root, 'pb', semver, nodeArch);
}

export async function resolveAndInstallPb(options: InstallOptions): Promise<InstalledPb> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const stream = options.logStream ?? process.stdout;
  const baseDir = options.workspaceDir || env.GITHUB_WORKSPACE || process.cwd();

  if (options.pbPathInput && options.pbPathInput.trim() !== '') {
    const rawPbPath = options.pbPathInput.trim();
    const explicitPath = path.isAbsolute(rawPbPath)
      ? path.normalize(rawPbPath)
      : path.resolve(baseDir, rawPbPath);
    let st: fs.Stats;
    try {
      st = fs.statSync(explicitPath);
    } catch {
      throw new Error(`Explicit pb-path "${explicitPath}" does not exist`);
    }
    if (!st.isFile()) {
      throw new Error(`Explicit pb-path "${explicitPath}" is not a regular file`);
    }
    const verRes = await execCommand(explicitPath, ['version'], { env });
    if (verRes.exitCode !== 0) {
      throw new Error(
        `Failed to run "${explicitPath} version" (exit ${verRes.exitCode}): ${verRes.stderr.trim()}`,
      );
    }
    const verOut = verRes.stdout.trim();
    const parsedVersion = verOut.startsWith('pb ') ? verOut.slice(3).trim() : verOut;
    addPath(path.dirname(explicitPath), env, platform);
    info(`Using pre-installed pb ${parsedVersion} at ${explicitPath}`, stream);
    return { version: parsedVersion, pbPath: explicitPath };
  }

  const target = mapPlatform(platform, arch);
  const requested = normalizeRequestedVersion(options.version);

  if (!requested.isLatest) {
    const semver = extractCleanSemver(requested.tag);
    const cachedBin = path.join(resolveToolCacheDir(env, semver, target.nodeArch), target.binName);
    if (fs.existsSync(cachedBin)) {
      addPath(path.dirname(cachedBin), env, platform);
      info(`Found cached pb ${requested.tag} in tool cache (${cachedBin})`, stream);
      return { version: requested.tag, pbPath: cachedBin };
    }
  }

  const explicitApi = options.apiBaseUrl ?? env.PB_ACTION_RELEASE_API_URL;
  const hasExplicitApi = Boolean(explicitApi && explicitApi.trim() !== '');
  const apiBase = (hasExplicitApi ? explicitApi! : DEFAULT_RELEASE_API_URL).replace(/\/+$/, '');
  const effectiveToken = shouldAttachTokenToReleaseApi(apiBase, hasExplicitApi, env)
    ? options.token
    : undefined;

  const repository = options.repository ?? env.PB_ACTION_REPO ?? 'greatliontech/pb';
  const releaseEndpoint = requested.isLatest
    ? `${apiBase}/repos/${repository}/releases/latest`
    : `${apiBase}/repos/${repository}/releases/tags/${encodeURIComponent(requested.tag)}`;

  const releaseBytes = await fetchWithGitHubAuth(
    releaseEndpoint,
    effectiveToken,
    'application/vnd.github+json',
  );
  let release: GitHubRelease;
  try {
    release = JSON.parse(releaseBytes.toString('utf8')) as GitHubRelease;
  } catch (err) {
    throw new Error(`Invalid JSON from ${releaseEndpoint}: ${(err as Error).message}`);
  }
  if (!release || typeof release.tag_name !== 'string' || !Array.isArray(release.assets)) {
    throw new Error(`Malformed release payload from ${releaseEndpoint}`);
  }

  const semver = extractCleanSemver(release.tag_name);
  const resolvedTag = release.tag_name.trim();
  const destDir = resolveToolCacheDir(env, semver, target.nodeArch);
  const destBin = path.join(destDir, target.binName);

  if (fs.existsSync(destBin)) {
    addPath(destDir, env, platform);
    info(`Found cached pb ${resolvedTag} in tool cache (${destBin})`, stream);
    return { version: resolvedTag, pbPath: destBin };
  }

  const binAsset = release.assets.find((a) => a.name === target.assetName);
  if (!binAsset) {
    throw new Error(
      `Release ${resolvedTag} in ${repository} does not contain asset "${target.assetName}"`,
    );
  }
  const checksumAsset = release.assets.find((a) => a.name === 'checksums.txt');
  if (!checksumAsset) {
    throw new Error(
      `Release ${resolvedTag} in ${repository} does not contain "checksums.txt"; refusing unverified binary install`,
    );
  }

  info(`Downloading pb ${resolvedTag} (${target.assetName})...`, stream);
  const [checksumBytes, binBytes] = await Promise.all([
    fetchWithGitHubAuth(checksumAsset.url, effectiveToken, 'application/octet-stream'),
    fetchWithGitHubAuth(binAsset.url, effectiveToken, 'application/octet-stream'),
  ]);

  const checksums = parseChecksums(checksumBytes.toString('utf8'));
  const expectedSha256 = checksums.get(target.assetName);
  if (!expectedSha256) {
    throw new Error(
      `checksums.txt in release ${resolvedTag} has no entry for "${target.assetName}"`,
    );
  }
  const actualSha256 = sha256Buffer(binBytes);
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `SHA-256 mismatch for ${target.assetName} (${resolvedTag}): expected ${expectedSha256}, got ${actualSha256}`,
    );
  }

  const stageBase = env.RUNNER_TEMP || os.tmpdir();
  const stageDir = fs.mkdtempSync(path.join(stageBase, 'pb-install-'));
  try {
    const stagedBin = path.join(stageDir, target.binName);
    fs.writeFileSync(stagedBin, binBytes, { mode: 0o755 });
    if (platform !== 'win32') {
      fs.chmodSync(stagedBin, 0o755);
    }
    fs.mkdirSync(destDir, { recursive: true });
    try {
      fs.renameSync(stagedBin, destBin);
    } catch {
      // Cross-device or concurrent-install fallback inside destDir with guaranteed cleanup.
      const localTmp = path.join(
        destDir,
        `.${target.binName}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`,
      );
      try {
        fs.copyFileSync(stagedBin, localTmp);
        if (platform !== 'win32') {
          fs.chmodSync(localTmp, 0o755);
        }
        fs.renameSync(localTmp, destBin);
      } catch (copyOrRenameErr) {
        if (!fs.existsSync(destBin)) {
          throw copyOrRenameErr;
        }
      } finally {
        fs.rmSync(localTmp, { force: true });
      }
    }
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  addPath(destDir, env, platform);
  info(`Installed and verified pb ${resolvedTag} (sha256:${actualSha256.slice(0, 12)}...)`, stream);
  return { version: resolvedTag, pbPath: destBin };
}

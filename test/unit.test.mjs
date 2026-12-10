import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import {
  emitFindingAnnotations,
  emitStderrCompilerAnnotations,
  normalizeWorkspacePath,
  parseCheckNdjson,
  parseFmtUnifiedDiff,
  parseGenerateDriftNdjson,
  renderStepSummary,
} from '../out/annotations.js';
import { netrcContainsMachine, prepareEphemeralGitHubNetrc } from '../out/auth.js';
import {
  discoverGovernedProject,
  hasApplicableRuleTests,
  inspectManifest,
  inspectManifestBreaking,
  parsePbWorkUseDirs,
  resolveCheckInvocation,
  resolveFmtArguments,
  stripYamlComment,
} from '../out/baseline.js';
import {
  STATE_CACHE_MATCHED_KEY,
  STATE_CACHE_PATH,
  STATE_CACHE_PRIMARY_KEY,
  computePbCacheKey,
  configureAndRestorePbCache,
  resolveDefaultPbCacheDir,
  savePbCacheFromState,
} from '../out/cache.js';
import {
  addPath,
  appendKeyValueFile,
  escapeCommandData,
  escapeCommandProperty,
  formatWorkflowCommand,
  getBooleanInput,
  getInput,
  getMultilineInput,
  isPathWithinOrEqual,
} from '../out/core.js';
import {
  extractCleanSemver,
  fetchWithGitHubAuth,
  mapPlatform,
  normalizeRequestedVersion,
  parseChecksums,
  resolveAndInstallPb,
  sha256Buffer,
  shouldAttachTokenToReleaseApi,
} from '../out/install.js';
import { parseActionConfig, runAction } from '../out/runner.js';

function captureStream() {
  const chunks = [];
  const stream = new PassThrough();
  stream.on('data', (c) => chunks.push(Buffer.from(c)));
  return {
    stream,
    read: () => Buffer.concat(chunks).toString('utf8'),
  };
}

function parseKeyValueHeredocFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const out = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line) {
      i++;
      continue;
    }
    const idx = line.indexOf('<<');
    assert.ok(idx > 0, `Expected heredoc marker in line: ${line}`);
    const key = line.slice(0, idx);
    const delim = line.slice(idx + 2);
    const bodyLines = [];
    i++;
    while (i < lines.length && lines[i] !== delim) {
      bodyLines.push(lines[i]);
      i++;
    }
    out[key] = bodyLines.join('\n');
    i++;
  }
  return out;
}

describe('action.yml and docs contract parity', () => {
  it('declares node24 main/post entrypoints and matches parseActionConfig + README', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const actionYml = fs.readFileSync(path.join(repoRoot, 'action.yml'), 'utf8');
    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');

    assert.match(actionYml, /using:\s*"node24"/);
    assert.match(actionYml, /main:\s*"dist\/index\.js"/);
    assert.match(actionYml, /post:\s*"dist\/post\.js"/);
    assert.match(actionYml, /post-if:\s*"always\(\)"/);

    const expectedInputs = [
      'version',
      'pb-path',
      'setup-only',
      'working-directory',
      'config',
      'include',
      'targets',
      'locked',
      'cache',
      'fmt',
      'verify-deps',
      'test',
      'check',
      'against',
      'generate',
      'job',
      'runner',
      'token',
    ];
    for (const inp of expectedInputs) {
      assert.match(actionYml, new RegExp(`^  ${inp}:`, 'm'), `action.yml missing input ${inp}`);
      assert.match(readme, new RegExp(`\\| \`${inp}\` \\|`), `README.md missing input ${inp}`);
    }

    const expectedOutputs = ['version', 'pb-path', 'cache-hit', 'errors-count', 'warnings-count'];
    for (const out of expectedOutputs) {
      assert.match(actionYml, new RegExp(`^  ${out}:`, 'm'), `action.yml missing output ${out}`);
      assert.match(readme, new RegExp(`\\| \`${out}\` \\|`), `README.md missing output ${out}`);
    }

    const defaults = parseActionConfig({});
    assert.equal(defaults.version, 'latest');
    assert.equal(defaults.setupOnly, false);
    assert.equal(defaults.workingDirectory, '.');
    assert.equal(defaults.locked, true);
    assert.equal(defaults.cache, true);
    assert.equal(defaults.fmt, true);
    assert.equal(defaults.verifyDeps, true);
    assert.equal(defaults.test, true);
    assert.equal(defaults.check, true);
    assert.equal(defaults.against, 'auto');
    assert.equal(defaults.generate, 'none');
  });
});

describe('core workflow commands, path boundaries, and inputs', () => {
  it('escapes colons, commas, percent signs, CR, and LF in properties and data', () => {
    assert.equal(escapeCommandData('100%\r\nnext'), '100%25%0D%0Anext');
    assert.equal(escapeCommandProperty('pb (buf:FIELD_NAME,v1)'), 'pb (buf%3AFIELD_NAME%2Cv1)');

    const cmd = formatWorkflowCommand(
      'error',
      { title: 'pb (buf:PACKAGE_DEFINED)', file: 'proto/a,b.proto', line: 12, col: 3 },
      'Line 1\nLine 2 50%',
    );
    assert.equal(
      cmd,
      '::error title=pb (buf%3APACKAGE_DEFINED),file=proto/a%2Cb.proto,line=12,col=3::Line 1%0ALine 2 50%25',
    );
  });

  it('guards path boundaries without prefix-sibling confusion or ..filename false negatives', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-bounds-'));
    try {
      const ws = path.join(tmp, 'ws');
      const wsOther = path.join(tmp, 'ws-other');
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(wsOther, { recursive: true });

      assert.equal(isPathWithinOrEqual(ws, ws), true);
      assert.equal(isPathWithinOrEqual(path.join(ws, '..foo.proto'), ws), true);
      assert.equal(isPathWithinOrEqual(wsOther, ws), false);
      assert.equal(isPathWithinOrEqual(path.join(ws, '..', 'ws-other', 'a.proto'), ws), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prioritizes canonical hyphenated INPUT_<NAME> env vars and validates booleans', () => {
    const env = {
      'INPUT_SETUP-ONLY': 'true',
      INPUT_SETUP_ONLY: 'false',
      INPUT_TARGETS: ' proto/a \n\n proto/b \r\n',
    };
    assert.equal(getInput('setup-only', env), 'true');
    assert.equal(getBooleanInput('setup-only', false, env), true);
    assert.deepEqual(getMultilineInput('targets', env), ['proto/a', 'proto/b']);
    assert.throws(() => getBooleanInput('locked', true, { INPUT_LOCKED: 'yes' }), /Invalid boolean/);
  });

  it('writes multiline heredoc values safely, rejects << keys, and preserves Windows Path casing', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-core-'));
    try {
      const outPath = path.join(tmp, 'output.txt');
      appendKeyValueFile(outPath, 'msg', 'line1\nline2');
      assert.deepEqual(parseKeyValueHeredocFile(outPath), { msg: 'line1\nline2' });
      assert.throws(() => appendKeyValueFile(outPath, 'BAD=KEY', 'v'), /Invalid GitHub Actions key/);
      assert.throws(() => appendKeyValueFile(outPath, 'BAD<<KEY', 'v'), /Invalid GitHub Actions key/);

      const winEnv = { Path: 'C:\\Windows\\System32', GITHUB_PATH: path.join(tmp, 'path.txt') };
      addPath('C:\\tools\\pb', winEnv, 'win32');
      assert.ok(winEnv.Path.endsWith(';C:\\Windows\\System32'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('install, GHE token isolation, redirect safety, and checksums', () => {
  it('maps all 6 supported platforms, scopes tokens to matching GitHub instances, and rejects unsafe tags', () => {
    assert.equal(mapPlatform('linux', 'x64').assetName, 'pb-linux-amd64');
    assert.equal(mapPlatform('linux', 'arm64').assetName, 'pb-linux-arm64');
    assert.equal(mapPlatform('darwin', 'x64').assetName, 'pb-darwin-amd64');
    assert.equal(mapPlatform('darwin', 'arm64').assetName, 'pb-darwin-arm64');
    assert.equal(mapPlatform('win32', 'x64').assetName, 'pb-windows-amd64.exe');
    assert.equal(mapPlatform('win32', 'arm64').binName, 'pb.exe');

    assert.throws(() => mapPlatform('freebsd', 'x64'), /Unsupported runner OS/);
    assert.throws(() => mapPlatform('linux', 'ia32'), /Unsupported runner architecture/);

    assert.deepEqual(normalizeRequestedVersion('0.3.0'), { isLatest: false, tag: 'v0.3.0' });
    assert.deepEqual(normalizeRequestedVersion('latest'), { isLatest: true, tag: 'latest' });
    assert.equal(extractCleanSemver('v0.3.0'), '0.3.0');
    assert.throws(() => extractCleanSemver('../v0.3.0'), /Refusing/);
    assert.throws(() => normalizeRequestedVersion('v1.0.0/../../bin'), /Invalid pb version/);

    // GHE token isolation: never attach a GHE GITHUB_TOKEN to https://api.github.com
    assert.equal(
      shouldAttachTokenToReleaseApi('https://api.github.com', false, {
        GITHUB_SERVER_URL: 'https://github.com',
      }),
      true,
    );
    assert.equal(
      shouldAttachTokenToReleaseApi('https://api.github.com', false, {
        GITHUB_SERVER_URL: 'https://ghe.corp.internal',
        GITHUB_API_URL: 'https://ghe.corp.internal/api/v3',
      }),
      false,
    );
    assert.equal(
      shouldAttachTokenToReleaseApi('http://127.0.0.1:8080', true, {
        GITHUB_SERVER_URL: 'https://ghe.corp.internal',
      }),
      true,
    );
  });

  it('refuses https -> http redirect downgrades', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'http://insecure.example/pb-linux-amd64' },
      });
    try {
      await assert.rejects(
        () => fetchWithGitHubAuth('https://api.github.com/assets/1', 'tok', 'application/octet-stream'),
        /Refusing insecure HTTP redirect downgrade/,
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('parses checksums.txt fail-closed on malformed or conflicting entries', () => {
    const valid = `${'a'.repeat(64)}  pb-linux-amd64\n${'b'.repeat(64)} *./pb-windows-amd64.exe\n`;
    const map = parseChecksums(valid);
    assert.equal(map.get('pb-linux-amd64'), 'a'.repeat(64));
    assert.equal(map.get('pb-windows-amd64.exe'), 'b'.repeat(64));

    assert.throws(() => parseChecksums('not-a-sha  pb-linux-amd64\n'), /Malformed line/);
    assert.throws(
      () =>
        parseChecksums(`${'a'.repeat(64)}  pb-linux-amd64\n${'b'.repeat(64)}  pb-linux-amd64\n`),
      /Conflicting SHA-256/,
    );
  });

  it('downloads via authenticated API, strips Authorization across cross-origin redirects, verifies SHA-256, and reuses tool cache', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-install-'));
    const fakeBin = Buffer.from('#!/bin/sh\necho "pb v0.3.0"\n', 'utf8');
    const goodDigest = sha256Buffer(fakeBin);
    let apiHits = 0;
    let blobSawAuthHeader = false;

    const blobServer = http.createServer((req, res) => {
      if (req.headers.authorization) {
        blobSawAuthHeader = true;
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Only one auth mechanism allowed');
        return;
      }
      if (req.url === '/blob/pb-linux-amd64') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(fakeBin);
        return;
      }
      if (req.url === '/blob/checksums.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${goodDigest}  pb-linux-amd64\n`);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise((r) => blobServer.listen(0, '127.0.0.1', r));
    const blobPort = blobServer.address().port;
    const blobBase = `http://127.0.0.1:${blobPort}`;

    let corruptChecksum = false;
    const apiServer = http.createServer((req, res) => {
      apiHits++;
      if (req.headers.authorization !== 'Bearer secret-gh-token') {
        res.writeHead(401).end('missing token');
        return;
      }
      const apiPort = apiServer.address().port;
      const apiBase = `http://127.0.0.1:${apiPort}`;
      if (req.url === '/repos/greatliontech/pb/releases/tags/v0.3.0') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v0.3.0',
            assets: [
              { name: 'pb-linux-amd64', url: `${apiBase}/assets/1` },
              { name: 'checksums.txt', url: `${apiBase}/assets/2` },
            ],
          }),
        );
        return;
      }
      if (req.url === '/assets/1') {
        res.writeHead(302, { Location: `${blobBase}/blob/pb-linux-amd64` }).end();
        return;
      }
      if (req.url === '/assets/2') {
        if (corruptChecksum) {
          res.writeHead(200).end(`${'0'.repeat(64)}  pb-linux-amd64\n`);
          return;
        }
        res.writeHead(302, { Location: `${blobBase}/blob/checksums.txt` }).end();
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
    const apiPort = apiServer.address().port;

    try {
      const toolCache = path.join(tmp, 'tool-cache');
      const env = {
        RUNNER_TOOL_CACHE: toolCache,
        RUNNER_TEMP: tmp,
        GITHUB_API_URL: 'https://ghe.unrelated.corp/api/v3',
        PATH: process.env.PATH ?? '',
      };
      const log = captureStream();

      corruptChecksum = true;
      await assert.rejects(
        () =>
          resolveAndInstallPb({
            version: 'v0.3.0',
            token: 'secret-gh-token',
            env,
            platform: 'linux',
            arch: 'x64',
            apiBaseUrl: `http://127.0.0.1:${apiPort}`,
            logStream: log.stream,
          }),
        /SHA-256 mismatch/,
      );
      assert.equal(fs.existsSync(path.join(toolCache, 'pb', '0.3.0', 'x64', 'pb')), false);

      corruptChecksum = false;
      const installed = await resolveAndInstallPb({
        version: 'v0.3.0',
        token: 'secret-gh-token',
        env,
        platform: 'linux',
        arch: 'x64',
        apiBaseUrl: `http://127.0.0.1:${apiPort}`,
        logStream: log.stream,
      });
      assert.equal(blobSawAuthHeader, false);
      assert.equal(installed.version, 'v0.3.0');
      assert.equal(fs.existsSync(installed.pbPath), true);

      const hitsBefore = apiHits;
      const cached = await resolveAndInstallPb({
        version: 'v0.3.0',
        token: 'secret-gh-token',
        env,
        platform: 'linux',
        arch: 'x64',
        apiBaseUrl: `http://127.0.0.1:${apiPort}`,
        logStream: log.stream,
      });
      assert.equal(cached.pbPath, installed.pbPath);
      assert.equal(apiHits, hitsBefore);
    } finally {
      apiServer.close();
      blobServer.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('cross-OS PBCACHE configuration and post-step save', () => {
  it('honors env.HOME, resolves relative PBCACHE against workspaceDir, includes dist/out & --config, and saves on miss', async () => {
    assert.equal(
      resolveDefaultPbCacheDir('linux', { HOME: '/env/alice' }),
      '/env/alice/.cache/pb',
    );
    assert.equal(
      resolveDefaultPbCacheDir('linux', { PBCACHE: '.pb-cache' }, '/home/alice', '/repo/ws'),
      '/repo/ws/.pb-cache',
    );
    assert.equal(
      resolveDefaultPbCacheDir('darwin', { HOME: '/Users/alice' }),
      '/Users/alice/Library/Caches/pb',
    );
    assert.equal(
      resolveDefaultPbCacheDir('win32', { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' }),
      'C:\\Users\\alice\\AppData\\Local\\pb',
    );

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-cache-'));
    try {
      const ws = path.join(tmp, 'ws');
      // `dist` is NOT excluded (only `.git`, `node_modules`, `vendor` are excluded per spec)
      fs.mkdirSync(path.join(ws, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(ws, 'node_modules', 'ignored'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'pb.yaml'), 'module: github.com/acme/a\n');
      fs.writeFileSync(path.join(ws, 'dist', 'pb.lock'), 'version: 1\n');
      fs.writeFileSync(path.join(ws, 'node_modules', 'ignored', 'pb.yaml'), 'ignored\n');

      const k1 = computePbCacheKey(ws, 'linux', 'x64');
      assert.ok(k1);
      assert.equal(k1.fileCount, 2);

      // Explicit --config file outside pb.yaml naming is also included in cache hash
      const customCfg = path.join(ws, 'custom-config.yaml');
      fs.writeFileSync(customCfg, 'module: github.com/acme/custom\n');
      const kWithCfg = computePbCacheKey(ws, 'linux', 'x64', customCfg);
      assert.equal(kWithCfg.fileCount, 3);
      assert.notEqual(kWithCfg.primaryKey, k1.primaryKey);

      const stateFile = path.join(tmp, 'state.txt');
      const envFile = path.join(tmp, 'env.txt');
      const pbCacheDir = path.join(tmp, 'pbcache');
      const env = {
        PBCACHE: pbCacheDir,
        GITHUB_STATE: stateFile,
        GITHUB_ENV: envFile,
      };
      const log = captureStream();

      const res = await configureAndRestorePbCache({
        enabled: true,
        workspaceDir: ws,
        env,
        platform: 'linux',
        arch: 'x64',
        logStream: log.stream,
        restoreImpl: async (_paths, _primary, restoreKeys) => `${restoreKeys[0]}older`,
      });
      assert.equal(res.cacheHit, false);

      const savedStates = parseKeyValueHeredocFile(stateFile);
      fs.mkdirSync(pbCacheDir, { recursive: true });
      fs.writeFileSync(path.join(pbCacheDir, 'entry'), 'cached');

      let savedKey = '';
      const didSave = await savePbCacheFromState({
        env: {
          [`STATE_${STATE_CACHE_PATH}`]: savedStates[STATE_CACHE_PATH],
          [`STATE_${STATE_CACHE_PRIMARY_KEY}`]: savedStates[STATE_CACHE_PRIMARY_KEY],
          [`STATE_${STATE_CACHE_MATCHED_KEY}`]: savedStates[STATE_CACHE_MATCHED_KEY],
        },
        logStream: log.stream,
        saveImpl: async (_paths, key) => {
          savedKey = key;
          return 1;
        },
      });
      assert.equal(didSave, true);
      assert.equal(savedKey, k1.primaryKey);

      const didSaveOnExact = await savePbCacheFromState({
        env: {
          [`STATE_${STATE_CACHE_PATH}`]: pbCacheDir,
          [`STATE_${STATE_CACHE_PRIMARY_KEY}`]: k1.primaryKey,
          [`STATE_${STATE_CACHE_MATCHED_KEY}`]: k1.primaryKey,
        },
        logStream: log.stream,
        saveImpl: async () => {
          throw new Error('should not be called');
        },
      });
      assert.equal(didSaveOnExact, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('ephemeral PBNETRC authentication', () => {
  it('preserves mid-token # in passwords, honors env.HOME, skips cleartext, and cleans up', () => {
    assert.equal(
      netrcContainsMachine('# machine github.com\nmachine corp.example login a password b', 'github.com'),
      false,
    );
    // Mid-token `#` inside password must NOT strip the following `machine github.com` token!
    assert.equal(
      netrcContainsMachine('machine other.example login a password foo#bar machine github.com login x password y', 'github.com'),
      true,
    );

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-netrc-'));
    try {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(home);
      fs.writeFileSync(path.join(home, '.netrc'), 'machine corp.internal login alice password secret\n');

      const insecure = prepareEphemeralGitHubNetrc({
        token: 'ghs_test123',
        env: { HOME: home, GITHUB_SERVER_URL: 'http://github.com', RUNNER_TEMP: tmp },
      });
      assert.deepEqual(insecure.envOverrides, {});

      // Uses env.HOME without explicit homeDir option
      const handle = prepareEphemeralGitHubNetrc({
        token: 'ghs_test123',
        env: { HOME: home, GITHUB_SERVER_URL: 'https://github.com', RUNNER_TEMP: tmp },
        platform: 'linux',
      });
      assert.ok(handle.envOverrides.PBNETRC);
      if (process.platform !== 'win32') {
        const st = fs.statSync(handle.envOverrides.PBNETRC);
        assert.equal(st.mode & 0o777, 0o600);
      }
      const written = fs.readFileSync(handle.envOverrides.PBNETRC, 'utf8');
      assert.match(written, /machine github\.com login x-access-token password ghs_test123/);
      assert.match(written, /machine corp\.internal login alice password secret/);

      const stagedPath = handle.envOverrides.PBNETRC;
      handle.cleanup();
      assert.equal(fs.existsSync(stagedPath), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('baseline resolution, YAML scanning, rule-test detection, and fmt target mapping', () => {
  it('handles escaped backslashes, nested params.against, multiline flow use, pb.work member scoping, and rule-test skipping', () => {
    // Escaped backslash before closing quote followed by `# comment`
    assert.equal(stripYamlComment('root: "proto\\\\" # trailing comment').trim(), 'root: "proto\\\\"');

    // Nested `breaking.params.<rule>.against` must NOT count as `breaking.against`!
    const nestedParamsYaml = [
      'module: github.com/acme/orders',
      'root: proto',
      'rulesets:',
      '  buf: github.com/greatliontech/buf-rules@v0.3.0',
      'breaking:',
      '  params:',
      '    buf:CUSTOM_RULE:',
      '      against: something',
    ].join('\n');
    assert.deepEqual(inspectManifest(nestedParamsYaml), {
      hasModule: true,
      rootSubdir: 'proto',
      hasBreakingSection: true,
      hasExplicitAgainst: false,
    });

    assert.deepEqual(inspectManifestBreaking('breaking: { params: { against: "x" }, enable: [FILE] }\n'), {
      hasBreakingSection: true,
      hasExplicitAgainst: false,
    });
    assert.deepEqual(inspectManifestBreaking('breaking: { against: "v1.0.0", enable: [FILE] }\n'), {
      hasBreakingSection: true,
      hasExplicitAgainst: true,
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-base-'));
    try {
      const ws = fs.realpathSync.native(tmp);
      const ordersDir = path.join(ws, 'services', 'orders');
      const commonDir = path.join(ws, 'services', 'common');
      fs.mkdirSync(path.join(ordersDir, 'proto', 'acme', 'v1'), { recursive: true });
      fs.mkdirSync(commonDir, { recursive: true });

      // Multiline flow `use: [\n ...\n]`
      const multilineWork = 'use: [\n  ./services/orders,\n  "./services/common"\n]\n';
      assert.deepEqual(parsePbWorkUseDirs(multilineWork, ws), [ordersDir, commonDir]);
      fs.writeFileSync(path.join(ws, 'pb.work'), multilineWork);

      // `orders` configures `breaking:` (with `root: proto`), whereas `common` is lint-only!
      fs.writeFileSync(
        path.join(ordersDir, 'pb.yaml'),
        'module: github.com/acme/orders\nroot: proto\nbreaking:\n  enable:\n    - FILE\n',
      );
      fs.writeFileSync(
        path.join(commonDir, 'pb.yaml'),
        'module: github.com/acme/common\nlint:\n  enable:\n    - STANDARD\n',
      );
      // Unreferenced local *.rules.yaml in commonDir must NOT trigger --against when breaking: is absent in pb.yaml
      fs.writeFileSync(
        path.join(commonDir, 'unused.rules.yaml'),
        'celEnv: 1\nrules:\n  - id: X\n    kind: breaking\n    target: file\n    cel: "true"\n',
      );

      const prEnv = {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_BASE_REF: 'main',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'acme/mono',
      };

      // Running inside `services/common` (lint-only member under pb.work) must NOT trigger --against!
      assert.deepEqual(
        resolveCheckInvocation({
          againstInput: 'auto',
          workingDir: commonDir,
          workspaceDir: ws,
          env: prEnv,
        }),
        { subcommand: 'check' },
      );

      // Running inside `services/orders` (breaking-enabled member under root pb.work) anchors subdir at pb.work root (repo root -> no subdir suffix)
      assert.deepEqual(
        resolveCheckInvocation({
          againstInput: 'auto',
          workingDir: ordersDir,
          workspaceDir: ws,
          env: prEnv,
        }),
        {
          subcommand: 'check',
          against: 'https://github.com/acme/mono.git#refs/heads/main',
        },
      );

      // Standalone subdirectory module (no root pb.work) anchors subdir at services/orders
      fs.rmSync(path.join(ws, 'pb.work'));
      const subPkgDir = path.join(ordersDir, 'proto', 'acme', 'v1');
      assert.deepEqual(
        resolveCheckInvocation({
          againstInput: 'auto',
          workingDir: subPkgDir,
          workspaceDir: ws,
          env: prEnv,
        }),
        {
          subcommand: 'check',
          against: 'https://github.com/acme/mono.git#refs/heads/main,subdir=services/orders',
        },
      );

      // Rule test discovery & fmt logical target mapping under `root: proto`
      fs.writeFileSync(path.join(subPkgDir, 'order.proto'), 'syntax = "proto3";\n');
      // Go unit-test schema `order_test.proto` WITHOUT any `*.rules.yaml` must NOT trigger `pb test`!
      fs.writeFileSync(path.join(subPkgDir, 'order_test.proto'), 'syntax = "proto3";\n');
      // Nested standalone module `examples/demo/pb.yaml` with its own rules+tests must be skipped (`skipNestedManifests`)!
      const nestedExampleDir = path.join(ordersDir, 'examples', 'demo');
      fs.mkdirSync(nestedExampleDir, { recursive: true });
      fs.writeFileSync(path.join(nestedExampleDir, 'pb.yaml'), 'module: github.com/acme/demo\n');
      fs.writeFileSync(path.join(nestedExampleDir, 'demo.rules.yaml'), 'celEnv: 1\nrules: []\n');
      fs.writeFileSync(path.join(nestedExampleDir, 'demo.test.yaml'), 'cases: []\n');

      const govOrders = discoverGovernedProject(ordersDir, ws);
      assert.equal(hasApplicableRuleTests(govOrders, ordersDir, []), false);
      assert.deepEqual(
        resolveFmtArguments(govOrders, ordersDir, [], ['acme/v1/order.proto']),
        [path.join('proto', 'acme', 'v1', 'order.proto')],
      );
      assert.deepEqual(resolveFmtArguments(govOrders, ordersDir, ['proto'], []), ['proto']);

      // Only once a paired `<stem>.rules.yaml` + `<stem>.test.yaml` exists in ordersDir does `pb test` activate
      fs.writeFileSync(path.join(ordersDir, 'orders.rules.yaml'), 'celEnv: 1\nrules: []\n');
      fs.writeFileSync(path.join(ordersDir, 'orders.test.yaml'), 'cases: []\n');
      assert.equal(hasApplicableRuleTests(govOrders, ordersDir, []), true);
      assert.equal(hasApplicableRuleTests(govOrders, ordersDir, ['acme/v1/order.proto']), false);

      // Combined `-I proto` + policy-only `--config` (without `module:`) preserves `-I proto` in protoSourceRoots
      const policyCfg = path.join(ws, 'policy.yaml');
      fs.writeFileSync(policyCfg, 'breaking:\n  enable: [FILE]\n');
      const govManifestFreePolicy = discoverGovernedProject(ordersDir, ws, policyCfg, ['proto']);
      assert.equal(govManifestFreePolicy.resolutionRootDir, ordersDir);
      assert.ok(govManifestFreePolicy.protoSourceRoots.includes(path.join(ordersDir, 'proto')));

      // Ancestor `<ws>/pb.yaml` above `<ws>/subws/pb.work` must NOT override `<ws>/subws/pb.work`'s members
      fs.writeFileSync(path.join(ws, 'pb.yaml'), 'module: github.com/acme/root\n');
      const subWs = path.join(ws, 'subws');
      const subMod = path.join(subWs, 'mod-a');
      fs.mkdirSync(subMod, { recursive: true });
      fs.writeFileSync(path.join(subWs, 'pb.work'), 'use:\n  - ./mod-a\n');
      fs.writeFileSync(path.join(subMod, 'pb.yaml'), 'module: github.com/acme/mod-a\n');
      const govSubWs = discoverGovernedProject(subWs, ws);
      assert.deepEqual(govSubWs.manifestFiles, [path.join(subMod, 'pb.yaml')]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('annotations, root/workspace/include path resolution, multi-line spans, and unified diff parsing', () => {
  it('resolves root: proto, pb.work, -I, and subdirectory working-directory paths, omits col on multi-line spans, and preserves a/ b/ fmt paths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-annot-'));
    try {
      const ws = fs.realpathSync.native(tmp);
      const protoRoot = path.join(ws, 'proto');
      fs.mkdirSync(path.join(protoRoot, 'acme', 'v1'), { recursive: true });
      fs.writeFileSync(path.join(protoRoot, 'acme', 'v1', 'order.proto'), 'syntax = "proto3";\n');

      // 1. Existing file under `root: proto` even when workingDir is `proto/acme/v1`!
      assert.equal(
        normalizeWorkspacePath(
          'acme/v1/order.proto',
          path.join(protoRoot, 'acme', 'v1'),
          ws,
          [protoRoot, ws],
        ),
        'proto/acme/v1/order.proto',
      );

      // 2. Deleted [baseline] file under multi-member `pb.work` resolves to the member with matching package dir!
      const commonProtoRoot = path.join(ws, 'apis', 'common', 'proto');
      const ordersProtoRoot = path.join(ws, 'apis', 'orders', 'proto');
      fs.mkdirSync(path.join(commonProtoRoot, 'acme', 'common', 'v1'), { recursive: true });
      fs.mkdirSync(path.join(ordersProtoRoot, 'acme', 'orders', 'v1'), { recursive: true });
      assert.equal(
        normalizeWorkspacePath(
          'acme/orders/v1/deleted.proto',
          ws,
          ws,
          [commonProtoRoot, ordersProtoRoot, ws],
        ),
        'apis/orders/proto/acme/orders/v1/deleted.proto',
      );

      // 3. Multi-line span (line 10 -> end_line 14) omits col and endColumn, while single-line span keeps them!
      const ndjson = [
        JSON.stringify({
          rule: 'buf:FIELD_LOWER_SNAKE_CASE',
          severity: 'error',
          message: 'Single-line span.',
          path: 'acme/v1/order.proto',
          line: 10,
          column: 3,
          end_line: 10,
          end_column: 17,
        }),
        JSON.stringify({
          rule: 'buf:MESSAGE_NO_DELETE',
          severity: 'error',
          message: 'Multi-line deleted message.',
          path: 'acme/v1/deleted.proto',
          line: 10,
          column: 1,
          end_line: 14,
          end_column: 2,
          base: true,
        }),
      ].join('\n');

      const parsed = parseCheckNdjson(ndjson);
      const out = captureStream();
      emitFindingAnnotations(parsed.findings, ws, ws, out.stream, [protoRoot, ws]);
      const lines = out.read().trim().split(/\r?\n/);

      assert.equal(
        lines[0],
        '::error title=pb (buf%3AFIELD_LOWER_SNAKE_CASE),file=proto/acme/v1/order.proto,line=10,endLine=10,col=3,endColumn=17::Single-line span.',
      );
      assert.equal(
        lines[1],
        '::error title=pb (buf%3AMESSAGE_NO_DELETE),file=proto/acme/v1/deleted.proto,line=10,endLine=14::[baseline] Multi-line deleted message.',
      );

      // 4. Windows drive-letter, wrapped subsystem, and bare root `pb.work` / `pb.lock` diagnostics on stderr
      const winDiag = captureStream();
      const diagCount = emitStderrCompilerAnnotations(
        [
          'pb: D:\\ws\\proto\\acme\\v1\\broken.proto:4:9: expected ";"',
          'pb: fmt: does not parse: acme/v1/order.proto:2:1: unexpected EOF',
          'pb: invalid schema: pb.work:3:1: unknown field "foo"',
        ].join('\n'),
        ws,
        ws,
        winDiag.stream,
        [protoRoot, ws],
      );
      assert.equal(diagCount, 3);
      assert.match(
        winDiag.read(),
        /file=D%3A\/ws\/proto\/acme\/v1\/broken\.proto,line=4,col=9::expected ";"/,
      );
      assert.match(
        winDiag.read(),
        /file=proto\/acme\/v1\/order\.proto,line=2,col=1::unexpected EOF/,
      );
      assert.match(
        winDiag.read(),
        /file=pb\.work,line=3,col=1::unknown field "foo"/,
      );

      // 5. `pb fmt -d` preserves top-level `a/` and `b/` directories without stripping them!
      const fmtDiff = [
        '--- a/v1/order.proto',
        '+++ a/v1/order.proto',
        '@@ -3,2 +3,2 @@',
        '-message  A {}',
        '+message A {}',
        ' message Tail {}',
        '--- b/v1/item.proto',
        '+++ b/v1/item.proto',
        '@@ -5 +5 @@',
        '-message  B {}',
        '+message B {}',
      ].join('\n');
      assert.deepEqual(parseFmtUnifiedDiff(fmtDiff), [
        { path: 'a/v1/order.proto', line: 3 },
        { path: 'b/v1/item.proto', line: 5 },
      ]);

      const md = renderStepSummary(
        'v0.3.0',
        [{ stage: 'check', status: 'failed', detail: '1 error | details' }],
        1,
        0,
      );
      assert.match(md, /\| `check` \| \*\*Failed\*\* \| 1 error \\\| details \|/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parses pb fmt diffs hunk-awarely (spoofing, multi-hunk, CRLF, truncated resync, whitespace, leaf symlinks)', () => {
    const spoofedFmtDiff = [
      '--- proto/spoofable.proto',
      '+++ proto/spoofable.proto',
      '@@ -4,5 +4,5 @@',
      ' // context',
      '--- fake/spoofed.proto',
      '+++ fake/spoofed.proto',
      '-@@ -99,1 +99,1 @@',
      '+@@ -99,1 +99,1 @@',
      '--- another/spoof.proto',
      '+++ another/spoof.proto',
      ' // tail',
      '\\ No newline at end of file',
      '@@ -20,2 +20,2 @@',
      '-message  Old {}',
      '+message Old {}',
      ' // end',
      // Negative controls (mismatched / /dev/null headers ignored)
      '--- /dev/null',
      '+++ proto/created.proto',
      '--- proto/left.proto',
      '+++ proto/right.proto',
      // Truncated hunk (`oldRem === 0 && newRem > 0`) still resynchronizes on next file header
      '--- proto/truncated.proto',
      '+++ proto/truncated.proto',
      '@@ -1,1 +1,2 @@',
      '-old',
      '+new1',
      '--- proto/next.proto',
      '+++ proto/next.proto',
      '@@ -8 +8 @@',
      '-message  B {}',
      '+message B {}',
    ].join('\r\n');

    assert.deepEqual(parseFmtUnifiedDiff(spoofedFmtDiff), [
      { path: 'proto/spoofable.proto', line: 4 },
      { path: 'proto/truncated.proto', line: 1 },
      { path: 'proto/next.proto', line: 8 },
    ]);

    // Leading/trailing whitespace and leaf symlinks are preserved when normalizeWorkspacePath runs with preserveWhitespace
    const wsSpace = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-spacepath-'));
    try {
      const realWs = fs.realpathSync.native(wsSpace);
      const sub = path.join(realWs, 'sub');
      fs.mkdirSync(path.join(sub, 'gen'), { recursive: true });
      fs.writeFileSync(path.join(sub, 'gen', 'stale.txt '), 'bye\n');
      assert.equal(normalizeWorkspacePath(' lead.txt', sub, realWs, [], true), 'sub/ lead.txt');
      assert.equal(
        normalizeWorkspacePath('gen/stale.txt ', sub, realWs, [], true),
        'sub/gen/stale.txt ',
      );

      if (process.platform !== 'win32') {
        const otherDir = path.join(realWs, 'sub', 'other');
        fs.mkdirSync(otherDir, { recursive: true });
        const inWsTarget = path.join(otherDir, 'target.txt');
        fs.writeFileSync(inWsTarget, 'target\n');
        const outWsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-symlink-out-'));
        try {
          const outTarget = path.join(outWsTmp, 'outside.txt');
          fs.writeFileSync(outTarget, 'outside\n');
          fs.symlinkSync(inWsTarget, path.join(sub, 'gen', 'in_link'));
          fs.symlinkSync(outTarget, path.join(sub, 'gen', 'out_link'));
          fs.symlinkSync(path.join(outWsTmp, 'missing_target'), path.join(sub, 'gen', 'dangling_link'));

          assert.equal(normalizeWorkspacePath('gen/in_link', sub, realWs, [], true), 'sub/gen/in_link');
          assert.equal(normalizeWorkspacePath('gen/out_link', sub, realWs, [], true), 'sub/gen/out_link');
          assert.equal(
            normalizeWorkspacePath('gen/dangling_link', sub, realWs, [], true),
            'sub/gen/dangling_link',
          );
        } finally {
          fs.rmSync(outWsTmp, { recursive: true, force: true });
        }
      }
    } finally {
      fs.rmSync(wsSpace, { recursive: true, force: true });
    }
  });

  it('parses pb generate --check -d --format json NDJSON exhaustively (modified, missing, extra, binary, malformed/negative controls)', () => {
    const ndjson = [
      JSON.stringify({
        path: 'gen/order.pb.go',
        abs_path: '/ws/apis/orders/gen/order.pb.go',
        kind: 'modified',
        binary: false,
        line: 12,
        diff: '--- gen/order.pb.go\n+++ gen/order.pb.go\n@@ -12 +12 @@\n-old\n+new\n',
      }),
      JSON.stringify({
        path: 'gen/new file.pb.go',
        abs_path: '/ws/apis/orders/gen/new file.pb.go',
        kind: 'missing',
        binary: false,
        diff: '--- /dev/null\n+++ gen/new file.pb.go\n@@ -0,0 +1 @@\n+hello\n',
      }),
      JSON.stringify({
        path: 'gen/a and b.bin',
        abs_path: '/ws/apis/orders/gen/a and b.bin',
        kind: 'extra',
        binary: true,
      }),
      // Fallback when only `path` is present, and non-positive/float line values omitted
      JSON.stringify({
        path: 'gen/empty.txt',
        kind: 'missing',
        binary: false,
        line: 0,
      }),
      JSON.stringify({
        path: 'gen/float_line.txt',
        abs_path: '/ws/gen/float_line.txt',
        kind: 'modified',
        binary: false,
        line: 2.5,
      }),
      // Negative controls: malformed JSON, unknown kind, missing both path & abs_path, primitive values
      'not valid json',
      'null',
      '42',
      JSON.stringify({ path: 'x', kind: 'unknown', binary: false }),
      JSON.stringify({ kind: 'modified', binary: false }),
      '',
    ].join('\r\n');

    assert.deepEqual(parseGenerateDriftNdjson(ndjson), [
      {
        path: 'gen/order.pb.go',
        abs_path: '/ws/apis/orders/gen/order.pb.go',
        kind: 'modified',
        binary: false,
        line: 12,
        diff: '--- gen/order.pb.go\n+++ gen/order.pb.go\n@@ -12 +12 @@\n-old\n+new\n',
      },
      {
        path: 'gen/new file.pb.go',
        abs_path: '/ws/apis/orders/gen/new file.pb.go',
        kind: 'missing',
        binary: false,
        diff: '--- /dev/null\n+++ gen/new file.pb.go\n@@ -0,0 +1 @@\n+hello\n',
      },
      {
        path: 'gen/a and b.bin',
        abs_path: '/ws/apis/orders/gen/a and b.bin',
        kind: 'extra',
        binary: true,
      },
      {
        path: 'gen/empty.txt',
        abs_path: '',
        kind: 'missing',
        binary: false,
      },
      {
        path: 'gen/float_line.txt',
        abs_path: '/ws/gen/float_line.txt',
        kind: 'modified',
        binary: false,
      },
    ]);
  });

  it('invokes pb generate (check with --format json and run) once with repeatable --job flags in non-Git workspaces and handles drift, compiler diagnostics, and plain/empty stderr', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-genstage-'));
    try {
      const ws = fs.realpathSync.native(tmp);
      const subDir = path.join(ws, 'apis', 'orders');
      const protoSub = path.join(subDir, 'proto');
      fs.mkdirSync(protoSub, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'pb.yaml'), 'module: github.com/acme/orders\nroot: proto\n');

      // Pre-seed RUNNER_TOOL_CACHE so this unit test runs hermetically without a live pb binary or network.
      const toolCache = path.join(ws, '.toolcache');
      const binName = process.platform === 'win32' ? 'pb.exe' : 'pb';
      const cachedDir = path.join(toolCache, 'pb', '0.3.0', process.arch);
      fs.mkdirSync(cachedDir, { recursive: true });
      fs.writeFileSync(path.join(cachedDir, binName), 'stub\n');

      const wsPosix = ws.split(path.sep).join('/');
      const calls = [];
      let nextRes = {
        exitCode: 1,
        stdout: [
          JSON.stringify({
            path: 'gen/order.pb.go',
            abs_path: `${wsPosix}/apis/orders/gen/order.pb.go`,
            kind: 'modified',
            binary: false,
            line: 12,
            diff: '--- gen/order.pb.go\n+++ gen/order.pb.go\n@@ -12 +12 @@\n-old\n+new\n',
          }),
          JSON.stringify({
            path: 'gen/new file.pb.go',
            abs_path: `${wsPosix}/apis/orders/gen/new file.pb.go`,
            kind: 'missing',
            binary: false,
            diff: '--- /dev/null\n+++ gen/new file.pb.go\n@@ -0,0 +1 @@\n+hello\n',
          }),
          JSON.stringify({
            path: 'gen/a and b.bin',
            abs_path: `${wsPosix}/apis/orders/gen/a and b.bin`,
            kind: 'extra',
            binary: true,
          }),
        ].join('\n'),
        stderr: '',
      };

      const mockExecPb = async (_cmd, args, opts) => {
        calls.push({ args, cwd: opts?.cwd, hasStdoutStream: Boolean(opts?.stdoutStream) });
        return nextRes;
      };

      // 1. Running generate: check from subdirectory `apis/orders/proto` inside a NON-GIT workspace!
      const log1 = captureStream();
      const res1 = await runAction({
        env: {
          GITHUB_WORKSPACE: ws,
          RUNNER_TOOL_CACHE: toolCache,
          INPUT_VERSION: 'v0.3.0',
          'INPUT_WORKING-DIRECTORY': 'apis/orders/proto',
          INPUT_CACHE: 'false',
          INPUT_FMT: 'false',
          'INPUT_VERIFY-DEPS': 'false',
          INPUT_TEST: 'false',
          INPUT_CHECK: 'false',
          INPUT_GENERATE: 'check',
          INPUT_JOB: 'go\nts',
          INPUT_RUNNER: 'native',
          INPUT_TARGETS: 'order.proto',
        },
        cwd: ws,
        logStream: log1.stream,
        execPbImpl: mockExecPb,
      });

      assert.equal(res1.passed, false);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].hasStdoutStream, false);
      assert.deepEqual(calls[0].args, [
        'generate',
        '--check',
        '-d',
        '--format',
        'json',
        '--locked',
        '--job',
        'go',
        '--job',
        'ts',
        '--runner',
        'native',
        'order.proto',
      ]);

      const out1 = log1.read();
      // Raw JSON should not be echoed directly; human-readable diffs and binary summary should appear in logs.
      assert.doesNotMatch(out1, /"abs_path"/);
      assert.match(out1, /--- gen\/order\.pb\.go/);
      assert.match(out1, /Binary file gen\/a and b\.bin differs \(extra\)/);
      assert.match(
        out1,
        /::error title=pb generate,file=apis\/orders\/gen\/order\.pb\.go,line=12::Generated output is out of date \(modified\); run "pb generate --job go --job ts" and commit changes/,
      );
      assert.match(
        out1,
        /::error title=pb generate,file=apis\/orders\/gen\/new file\.pb\.go::Generated output is out of date \(missing\); run "pb generate --job go --job ts" and commit changes/,
      );
      assert.match(
        out1,
        /::error title=pb generate,file=apis\/orders\/gen\/a and b\.bin::Generated output is out of date \(extra\); run "pb generate --job go --job ts" and commit changes/,
      );

      // 2. Non-drift failure with file:line:col compiler diagnostic on stderr (diagCount > 0)
      calls.length = 0;
      nextRes = {
        exitCode: 1,
        stdout: '',
        stderr: 'pb: pb.yaml:5:1: unknown job "missing"\n',
      };
      const log2 = captureStream();
      const res2 = await runAction({
        env: {
          GITHUB_WORKSPACE: ws,
          RUNNER_TOOL_CACHE: toolCache,
          INPUT_VERSION: 'v0.3.0',
          'INPUT_WORKING-DIRECTORY': 'apis/orders',
          INPUT_CACHE: 'false',
          INPUT_FMT: 'false',
          'INPUT_VERIFY-DEPS': 'false',
          INPUT_TEST: 'false',
          INPUT_CHECK: 'false',
          INPUT_GENERATE: 'check',
          INPUT_JOB: 'missing',
        },
        cwd: ws,
        logStream: log2.stream,
        execPbImpl: mockExecPb,
      });
      assert.equal(res2.passed, false);
      assert.match(
        log2.read(),
        /::error title=pb,file=apis\/orders\/pb\.yaml,line=5,col=1::unknown job "missing"/,
      );

      // 3. Non-drift failure with plain stderr (diagCount === 0) and empty stderr fallback
      calls.length = 0;
      nextRes = {
        exitCode: 1,
        stdout: '',
        stderr: 'pb: config error: generate.jobs.missing is not defined in active project\n',
      };
      const log3 = captureStream();
      const res3 = await runAction({
        env: {
          GITHUB_WORKSPACE: ws,
          RUNNER_TOOL_CACHE: toolCache,
          INPUT_VERSION: 'v0.3.0',
          'INPUT_WORKING-DIRECTORY': 'apis/orders',
          INPUT_CACHE: 'false',
          INPUT_FMT: 'false',
          'INPUT_VERIFY-DEPS': 'false',
          INPUT_TEST: 'false',
          INPUT_CHECK: 'false',
          INPUT_GENERATE: 'check',
          INPUT_JOB: 'missing',
        },
        cwd: ws,
        logStream: log3.stream,
        execPbImpl: mockExecPb,
      });
      assert.equal(res3.passed, false);
      assert.match(
        log3.read(),
        /::error title=pb generate::pb: config error: generate\.jobs\.missing is not defined in active project/,
      );

      nextRes = { exitCode: 2, stdout: '', stderr: '' };
      const log4 = captureStream();
      const res4 = await runAction({
        env: {
          GITHUB_WORKSPACE: ws,
          RUNNER_TOOL_CACHE: toolCache,
          INPUT_VERSION: 'v0.3.0',
          'INPUT_WORKING-DIRECTORY': 'apis/orders',
          INPUT_CACHE: 'false',
          INPUT_FMT: 'false',
          'INPUT_VERIFY-DEPS': 'false',
          INPUT_TEST: 'false',
          INPUT_CHECK: 'false',
          INPUT_GENERATE: 'check',
          INPUT_JOB: 'missing',
        },
        cwd: ws,
        logStream: log4.stream,
        execPbImpl: mockExecPb,
      });
      assert.equal(res4.passed, false);
      assert.match(log4.read(), /::error title=pb generate::pb generate --job missing failed/);
      assert.equal(res4.stages[0].detail, 'Exited with code 2');

      // 3b. Non-drift failure with unrecognized stdout surfaces suppressed stdout via standalone log line
      //     (both when stderr is empty and when stderr is also present)
      nextRes = { exitCode: 1, stdout: 'unexpected wrapper output\nline two\n', stderr: '' };
      const log4b = captureStream();
      const res4b = await runAction({
        env: {
          GITHUB_WORKSPACE: ws,
          RUNNER_TOOL_CACHE: toolCache,
          INPUT_VERSION: 'v0.3.0',
          'INPUT_WORKING-DIRECTORY': 'apis/orders',
          INPUT_CACHE: 'false',
          INPUT_FMT: 'false',
          'INPUT_VERIFY-DEPS': 'false',
          INPUT_TEST: 'false',
          INPUT_CHECK: 'false',
          INPUT_GENERATE: 'check',
        },
        cwd: ws,
        logStream: log4b.stream,
        execPbImpl: mockExecPb,
      });
      assert.equal(res4b.passed, false);
      assert.match(log4b.read(), /^unexpected wrapper output\r?\nline two$/m);
      assert.match(log4b.read(), /::error title=pb generate::unexpected wrapper output%0Aline two/);
      assert.equal(res4b.stages[0].detail, 'unexpected wrapper output');

      nextRes = { exitCode: 1, stdout: 'suppressed stdout detail\n', stderr: 'pb: fatal error\n' };
      const log4c = captureStream();
      const res4c = await runAction({
        env: {
          GITHUB_WORKSPACE: ws,
          RUNNER_TOOL_CACHE: toolCache,
          INPUT_VERSION: 'v0.3.0',
          'INPUT_WORKING-DIRECTORY': 'apis/orders',
          INPUT_CACHE: 'false',
          INPUT_FMT: 'false',
          'INPUT_VERIFY-DEPS': 'false',
          INPUT_TEST: 'false',
          INPUT_CHECK: 'false',
          INPUT_GENERATE: 'check',
        },
        cwd: ws,
        logStream: log4c.stream,
        execPbImpl: mockExecPb,
      });
      assert.equal(res4c.passed, false);
      assert.match(log4c.read(), /^suppressed stdout detail$/m);
      assert.match(log4c.read(), /::error title=pb generate::pb: fatal error/);
      assert.equal(res4c.stages[0].detail, 'pb: fatal error');

      // 4. `generate: run` (passing without jobs, passing with multiple jobs, and failing)
      calls.length = 0;
      nextRes = { exitCode: 0, stdout: '', stderr: '' };
      const runDefaultRes = await runAction({
        env: {
          GITHUB_WORKSPACE: ws,
          RUNNER_TOOL_CACHE: toolCache,
          INPUT_VERSION: 'v0.3.0',
          'INPUT_WORKING-DIRECTORY': 'apis/orders',
          INPUT_CACHE: 'false',
          INPUT_FMT: 'false',
          'INPUT_VERIFY-DEPS': 'false',
          INPUT_TEST: 'false',
          INPUT_CHECK: 'false',
          INPUT_GENERATE: 'run',
        },
        cwd: ws,
        logStream: captureStream().stream,
        execPbImpl: mockExecPb,
      });
      assert.equal(runDefaultRes.passed, true);
      assert.equal(calls[0].hasStdoutStream, true);
      assert.deepEqual(calls[0].args, ['generate', '--locked']);
      assert.deepEqual(runDefaultRes.stages[0], {
        stage: 'generate',
        status: 'passed',
        detail: 'Completed code generation',
      });

      calls.length = 0;
      const runJobsRes = await runAction({
        env: {
          GITHUB_WORKSPACE: ws,
          RUNNER_TOOL_CACHE: toolCache,
          INPUT_VERSION: 'v0.3.0',
          'INPUT_WORKING-DIRECTORY': 'apis/orders',
          INPUT_CACHE: 'false',
          INPUT_FMT: 'false',
          'INPUT_VERIFY-DEPS': 'false',
          INPUT_TEST: 'false',
          INPUT_CHECK: 'false',
          INPUT_GENERATE: 'run',
          INPUT_JOB: 'go\nts',
          INPUT_LOCKED: 'false',
        },
        cwd: ws,
        logStream: captureStream().stream,
        execPbImpl: mockExecPb,
      });
      assert.equal(runJobsRes.passed, true);
      assert.deepEqual(calls[0].args, ['generate', '--job', 'go', '--job', 'ts']);
      assert.deepEqual(runJobsRes.stages[0], {
        stage: 'generate',
        status: 'passed',
        detail: 'Completed job(s): go, ts',
      });

      nextRes = { exitCode: 1, stdout: '', stderr: 'pb: plugin crashed\n' };
      const runFailLog = captureStream();
      const runFailRes = await runAction({
        env: {
          GITHUB_WORKSPACE: ws,
          RUNNER_TOOL_CACHE: toolCache,
          INPUT_VERSION: 'v0.3.0',
          'INPUT_WORKING-DIRECTORY': 'apis/orders',
          INPUT_CACHE: 'false',
          INPUT_FMT: 'false',
          'INPUT_VERIFY-DEPS': 'false',
          INPUT_TEST: 'false',
          INPUT_CHECK: 'false',
          INPUT_GENERATE: 'run',
        },
        cwd: ws,
        logStream: runFailLog.stream,
        execPbImpl: mockExecPb,
      });
      assert.equal(runFailRes.passed, false);
      assert.match(runFailLog.read(), /::error title=pb generate::pb: plugin crashed/);
      assert.equal(runFailRes.stages[0].detail, 'pb: plugin crashed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

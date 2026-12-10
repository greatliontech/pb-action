import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import { execCommand } from '../out/exec.js';
import { sha256Buffer } from '../out/install.js';
import { runAction } from '../out/runner.js';

function resolveLivePbBinary() {
  const candidates = [
    process.env.PB_TEST_BINARY,
    path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'pb.exe' : 'pb'),
  ].filter(Boolean);

  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) {
      return cand;
    }
  }
  throw new Error(
    'Live pb binary not found (set PB_TEST_BINARY or install pb to ~/.local/bin/pb)',
  );
}

function captureStream() {
  const chunks = [];
  const stream = new PassThrough();
  stream.on('data', (c) => chunks.push(Buffer.from(c)));
  return {
    stream,
    read: () => Buffer.concat(chunks).toString('utf8'),
  };
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    encoding: 'utf8',
  });
}

function makeIsolatedEnv(tmpRoot, overrides = {}) {
  const home = path.join(tmpRoot, 'home');
  const pbCache = path.join(tmpRoot, 'pbcache');
  const toolCache = path.join(tmpRoot, 'toolcache');
  const runnerTemp = path.join(tmpRoot, 'runnertemp');
  const outputFile = path.join(tmpRoot, 'github_output.txt');
  const envFile = path.join(tmpRoot, 'github_env.txt');
  const pathFile = path.join(tmpRoot, 'github_path.txt');
  const stateFile = path.join(tmpRoot, 'github_state.txt');
  const summaryFile = path.join(tmpRoot, 'github_summary.md');

  for (const d of [home, pbCache, toolCache, runnerTemp]) {
    fs.mkdirSync(d, { recursive: true });
  }

  return {
    env: {
      PATH: process.env.PATH ?? '',
      Path: process.env.Path ?? process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? '',
      WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? '',
      ComSpec: process.env.ComSpec ?? '',
      LOCALAPPDATA: process.env.LOCALAPPDATA ?? '',
      PATHEXT: process.env.PATHEXT ?? '',
      TEMP: runnerTemp,
      TMP: runnerTemp,
      HOME: home,
      USERPROFILE: home,
      PBCACHE: pbCache,
      RUNNER_TOOL_CACHE: toolCache,
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: outputFile,
      GITHUB_ENV: envFile,
      GITHUB_PATH: pathFile,
      GITHUB_STATE: stateFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      ...overrides,
    },
    files: { outputFile, envFile, pathFile, stateFile, summaryFile },
  };
}

const LOCAL_RULES_YAML = `celEnv: 1
rules:
  - id: MESSAGE_PASCAL_CASE
    kind: lint
    target: message
    severity: error
    message: "Message name must start with an uppercase ASCII letter."
    cel: "message.name.matches('^[A-Z][A-Za-z0-9]*$')"
  - id: NO_MESSAGE_DELETE
    kind: breaking
    target: message
    severity: error
    message: "Baseline message must not be deleted."
    cel: "new != null"
`;

const LOCAL_RULE_TEST_YAML = `cases:
  - name: valid_pascal_message
    rules:
      - MESSAGE_PASCAL_CASE
    files:
      acme/v1/ok.proto: |
        syntax = "proto3";
        package acme.v1;
        message OrderPlaced {}
`;

const CLEAN_ORDER_PROTO = `syntax = "proto3";

package acme.orders.v1;

message Order {
  string order_id = 1;
}

message LineItem {
  string sku = 1;
}
`;

const MANIFEST_YAML = (modulePath, rootLine = '', rulesPath = '.') => `module: ${modulePath}
${rootLine}rulesets:
  local: ${rulesPath}
lint:
  enable:
    - local:MESSAGE_PASCAL_CASE
breaking:
  enable:
    - local:NO_MESSAGE_DELETE
`;

function encodeVarint(n) {
  const bytes = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeFieldBytes(fieldNum, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeCodeGeneratorResponse(files) {
  return Buffer.concat(
    files.map((f) =>
      encodeFieldBytes(
        15,
        Buffer.concat([encodeFieldBytes(1, f.name), encodeFieldBytes(15, f.content)]),
      ),
    ),
  );
}

function inlineLocalPluginYaml(tmpRoot, files) {
  const wire = encodeCodeGeneratorResponse(files);
  if (process.platform !== 'win32') {
    // Use native POSIX `printf "%b"` (< 4 MiB VA, safe under Linux RLIMIT_AS=2GiB fallback
    // on GitHub Actions runners without delegated cgroup v2).
    const octalPayload = Array.from(wire, (b) => `\\0${b.toString(8).padStart(3, '0')}`).join('');
    return `["printf", "%b", ${JSON.stringify(octalPayload)}]`;
  }
  // On Windows, stage a standalone copy of node.exe in an isolated single-file directory so
  // Windows AppContainer grants ACLs only to this user-owned 1-file folder (never mutating the
  // Node toolcache tree).
  const binDir = path.join(tmpRoot, 'local-node');
  const isolatedNode = path.join(binDir, 'node.exe');
  if (!fs.existsSync(isolatedNode)) {
    fs.mkdirSync(binDir, { recursive: true });
    fs.copyFileSync(process.execPath, isolatedNode);
  }
  const script = `process.stdout.write(Buffer.from("${wire.toString('hex')}","hex"))`;
  return `[${JSON.stringify(isolatedNode)}, "-e", ${JSON.stringify(script)}]`;
}

function snapshotTree(rootDir) {
  const entries = new Map();
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (ent.isDirectory()) {
        entries.set(`${rel}/`, null);
        walk(full);
      } else {
        entries.set(rel, fs.readFileSync(full).toString('hex'));
      }
    }
  };
  walk(rootDir);
  return Object.fromEntries([...entries.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

describe('live pb end-to-end integration', () => {
  const pbBin = resolveLivePbBinary();

  it('passes zero-config gate on a standard repository with zero *_test.proto / *.test.yaml suites', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-e2e-notests-'));
    try {
      const repoDir = path.join(tmp, 'repo');
      fs.mkdirSync(path.join(repoDir, 'proto', 'acme', 'orders', 'v1'), { recursive: true });

      fs.writeFileSync(
        path.join(repoDir, 'pb.yaml'),
        `module: github.com/acme/orders\nroot: proto\n`,
      );
      fs.writeFileSync(
        path.join(repoDir, 'proto', 'acme', 'orders', 'v1', 'order.proto'),
        CLEAN_ORDER_PROTO,
      );

      execFileSync(pbBin, ['fmt', '-w'], { cwd: repoDir });
      execFileSync(pbBin, ['dep', 'tidy'], { cwd: repoDir });

      git(repoDir, ['init', '-b', 'main']);
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'feat: initial schema without rule tests']);

      const { env, files } = makeIsolatedEnv(tmp, {
        GITHUB_WORKSPACE: repoDir,
        'INPUT_PB-PATH': pbBin,
        INPUT_CACHE: 'false',
      });
      const log = captureStream();

      const res = await runAction({ env, cwd: repoDir, logStream: log.stream });
      assert.equal(res.passed, true, `Unexpected failure:\n${log.read()}`);

      const summary = fs.readFileSync(files.summaryFile, 'utf8');
      assert.match(summary, /\| `fmt` \| \*\*Passed\*\*/);
      assert.match(summary, /\| `verify-deps` \| \*\*Passed\*\*/);
      assert.match(summary, /\| `test` \| \*\*Skipped\*\*/);
      assert.match(summary, /\| `check` \| \*\*Passed\*\*/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('passes full gate (fmt, verify-deps, test, check with breaking baseline) when rule tests exist', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-e2e-pass-'));
    try {
      const repoDir = path.join(tmp, 'repo');
      fs.mkdirSync(path.join(repoDir, 'acme', 'orders', 'v1'), { recursive: true });

      fs.writeFileSync(path.join(repoDir, 'pb.yaml'), MANIFEST_YAML('github.com/acme/orders'));
      fs.writeFileSync(path.join(repoDir, 'acme.rules.yaml'), LOCAL_RULES_YAML);
      fs.writeFileSync(path.join(repoDir, 'acme.test.yaml'), LOCAL_RULE_TEST_YAML);
      fs.writeFileSync(path.join(repoDir, 'acme', 'orders', 'v1', 'order.proto'), CLEAN_ORDER_PROTO);

      execFileSync(pbBin, ['fmt', '-w'], { cwd: repoDir });
      execFileSync(pbBin, ['dep', 'tidy'], { cwd: repoDir });

      git(repoDir, ['init', '-b', 'main']);
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'feat: initial schema']);

      const { env, files } = makeIsolatedEnv(tmp, {
        GITHUB_WORKSPACE: repoDir,
        'INPUT_PB-PATH': pbBin,
        INPUT_CACHE: 'false',
        INPUT_AGAINST: 'main',
      });
      const log = captureStream();

      const res = await runAction({ env, cwd: repoDir, logStream: log.stream });
      assert.equal(res.passed, true, `Unexpected gate failure:\n${log.read()}`);
      assert.equal(res.errorsCount, 0);
      assert.equal(res.warningsCount, 0);

      const summary = fs.readFileSync(files.summaryFile, 'utf8');
      assert.match(summary, /\| `fmt` \| \*\*Passed\*\*/);
      assert.match(summary, /\| `verify-deps` \| \*\*Passed\*\*/);
      assert.match(summary, /\| `test` \| \*\*Passed\*\*/);
      assert.match(summary, /\| `check` \| \*\*Passed\*\*/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports workspace-relative fmt, lint, and multi-line [baseline] breaking annotations under root: proto in a monorepo subdirectory', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-e2e-fail-'));
    try {
      const wsDir = path.join(tmp, 'mono');
      const svcDir = path.join(wsDir, 'apis', 'orders');
      fs.mkdirSync(path.join(svcDir, 'proto', 'acme', 'orders', 'v1'), { recursive: true });
      fs.mkdirSync(path.join(svcDir, 'rules'), { recursive: true });

      fs.writeFileSync(
        path.join(svcDir, 'pb.yaml'),
        MANIFEST_YAML('github.com/acme/mono/apis/orders', 'root: proto\n', './rules'),
      );
      fs.writeFileSync(path.join(svcDir, 'rules', 'acme.rules.yaml'), LOCAL_RULES_YAML);
      fs.writeFileSync(path.join(svcDir, 'rules', 'acme.test.yaml'), LOCAL_RULE_TEST_YAML);
      fs.writeFileSync(
        path.join(svcDir, 'proto', 'acme', 'orders', 'v1', 'order.proto'),
        CLEAN_ORDER_PROTO,
      );

      execFileSync(pbBin, ['fmt', '-w'], { cwd: svcDir });
      execFileSync(pbBin, ['dep', 'tidy'], { cwd: svcDir });

      git(wsDir, ['init', '-b', 'main']);
      git(wsDir, ['add', '.']);
      git(wsDir, ['commit', '-m', 'feat: baseline orders schema']);

      // Introduce unformatted spacing + lowercase lint violation + deleted Order & LineItem breaking violations.
      fs.writeFileSync(
        path.join(svcDir, 'proto', 'acme', 'orders', 'v1', 'order.proto'),
        `syntax = "proto3";\npackage acme.orders.v1;\nmessage   bad_name {\n  string id = 1;\n}\n`,
      );

      const { env } = makeIsolatedEnv(tmp, {
        GITHUB_WORKSPACE: wsDir,
        'INPUT_PB-PATH': pbBin,
        'INPUT_WORKING-DIRECTORY': 'apis/orders',
        INPUT_CACHE: 'false',
        INPUT_AGAINST: 'main',
      });
      const log = captureStream();

      const res = await runAction({ env, cwd: wsDir, logStream: log.stream });
      assert.equal(res.passed, false);
      assert.equal(res.errorsCount, 3);

      const output = log.read();
      // 1. fmt annotation normalized to workspace root (apis/orders/proto/...)
      assert.match(
        output,
        /::error title=pb fmt,file=apis\/orders\/proto\/acme\/orders\/v1\/order\.proto,line=\d+::File is not canonically formatted/,
      );
      // 2. lint annotation resolves root: proto -> apis/orders/proto/... and omits col/endColumn on multi-line message span
      assert.match(
        output,
        /::error title=pb \(local%3AMESSAGE_PASCAL_CASE\),file=apis\/orders\/proto\/acme\/orders\/v1\/order\.proto,line=3,endLine=5::Message name must start with an uppercase ASCII letter\./,
      );
      // 3. breaking annotation carries [baseline] prefix at apis/orders/proto/... and omits col/endColumn on multi-line span
      assert.match(
        output,
        /::error title=pb \(local%3ANO_MESSAGE_DELETE\),file=apis\/orders\/proto\/acme\/orders\/v1\/order\.proto,line=\d+,endLine=\d+::\[baseline\] Baseline message must not be deleted\./,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executes compiled dist/index.js and dist/post.js bundles directly as child processes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-e2e-bundle-'));
    const realPbBytes = fs.readFileSync(pbBin);
    const digest = sha256Buffer(realPbBytes);
    const assetOs =
      process.platform === 'darwin'
        ? 'darwin'
        : process.platform === 'win32'
          ? 'windows'
          : 'linux';
    const assetArch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const assetName = `pb-${assetOs}-${assetArch}${assetOs === 'windows' ? '.exe' : ''}`;

    const server = http.createServer((req, res) => {
      const port = server.address().port;
      const base = `http://127.0.0.1:${port}`;
      if (req.url === '/repos/greatliontech/pb/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v0.3.0',
            assets: [
              { name: assetName, url: `${base}/assets/bin` },
              { name: 'checksums.txt', url: `${base}/assets/sums` },
            ],
          }),
        );
        return;
      }
      if (req.url === '/assets/bin') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(realPbBytes);
        return;
      }
      if (req.url === '/assets/sums') {
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`${digest}  ${assetName}\n`);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    try {
      const repoRoot = path.resolve(import.meta.dirname, '..');
      const distIndex = path.join(repoRoot, 'dist', 'index.js');
      const distPost = path.join(repoRoot, 'dist', 'post.js');

      const ws = path.join(tmp, 'ws');
      fs.mkdirSync(ws);
      fs.writeFileSync(path.join(ws, 'pb.yaml'), 'module: github.com/acme/bundle\n');

      const { env, files } = makeIsolatedEnv(tmp, {
        GITHUB_WORKSPACE: ws,
        PB_ACTION_RELEASE_API_URL: `http://127.0.0.1:${port}`,
        'INPUT_SETUP-ONLY': 'true',
        INPUT_CACHE: 'true',
      });

      const mainRun = await execCommand(process.execPath, [distIndex], { cwd: ws, env });
      assert.equal(mainRun.exitCode, 0, `dist/index.js failed:\n${mainRun.stdout}\n${mainRun.stderr}`);
      const postRun = await execCommand(process.execPath, [distPost], { cwd: ws, env });
      assert.equal(postRun.exitCode, 0, `dist/post.js failed:\n${postRun.stdout}\n${postRun.stderr}`);

      const addedPath = fs.readFileSync(files.pathFile, 'utf8').trim();
      assert.ok(addedPath.length > 0);
      const installedBin = path.join(
        addedPath,
        process.platform === 'win32' ? 'pb.exe' : 'pb',
      );
      assert.equal(fs.existsSync(installedBin), true);
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('verifies read-only live pb generate --check -d (clean, multi-job, modified/missing/extra/binary drift, zero disk mutation, non-Git workspace)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-e2e-gen-'));
    try {
      const ws = path.join(tmp, 'workspace');
      const subDir = path.join(ws, 'subrepo');
      fs.mkdirSync(path.join(subDir, 'proto', 'acme', 'orders', 'v1'), { recursive: true });
      fs.writeFileSync(
        path.join(subDir, 'proto', 'acme', 'orders', 'v1', 'order.proto'),
        CLEAN_ORDER_PROTO,
      );

      const apiFiles = [
        { name: 'sdk.txt', content: 'header\n++ spoofed/fake.txt\nfooter\n' },
        { name: 'new file.txt', content: 'created\n' },
      ];
      const binFiles = [
        { name: 'a and b.bin', content: Buffer.from([0x00, 0x01, 0x02, 0xff]) },
      ];

      fs.writeFileSync(
        path.join(subDir, 'pb.yaml'),
        [
          'module: github.com/acme/subrepo',
          'root: proto',
          'trust:',
          '  allow_local: true',
          'generate:',
          '  jobs:',
          '    api:',
          '      clean: true',
          '      plugins:',
          `        - local: ${inlineLocalPluginYaml(tmp, apiFiles)}`,
          '          out: gen/api',
          '    bin:',
          '      clean: true',
          '      plugins:',
          `        - local: ${inlineLocalPluginYaml(tmp, binFiles)}`,
          '          out: gen/bin',
          '',
        ].join('\n'),
      );
      const setupEnvDir = path.join(tmp, 'env-setup');
      const cleanEnvDir = path.join(tmp, 'env-clean');
      const dirtyEnvDir = path.join(tmp, 'env-dirty');
      const setupIso = makeIsolatedEnv(setupEnvDir);
      execFileSync(pbBin, ['dep', 'tidy'], { cwd: subDir, env: setupIso.env });
      // Materialize initial clean outputs using live `pb generate --job api --job bin` (no Git repo at all!).
      execFileSync(pbBin, ['generate', '--job', 'api', '--job', 'bin'], {
        cwd: subDir,
        env: setupIso.env,
      });

      // 1. Clean pass with repeatable --job in a non-Git workspace
      const cleanSetup = makeIsolatedEnv(cleanEnvDir, {
        GITHUB_WORKSPACE: ws,
        'INPUT_PB-PATH': pbBin,
        'INPUT_WORKING-DIRECTORY': 'subrepo',
        INPUT_CACHE: 'false',
        INPUT_FMT: 'false',
        'INPUT_VERIFY-DEPS': 'false',
        INPUT_TEST: 'false',
        INPUT_CHECK: 'false',
        INPUT_GENERATE: 'check',
        INPUT_JOB: 'api\nbin',
      });
      const cleanLog = captureStream();
      const cleanRes = await runAction({ env: cleanSetup.env, cwd: ws, logStream: cleanLog.stream });
      assert.equal(cleanRes.passed, true, `Unexpected clean failure:\n${cleanLog.read()}`);
      assert.match(
        fs.readFileSync(cleanSetup.files.summaryFile, 'utf8'),
        /\| `generate` \| \*\*Passed\*\* \| Generated outputs match disk \(job\(s\): api, bin\) \|/,
      );

      // 2. Introduce all 4 drift classes: modified (with hunk-body spoof content), missing (file with space),
      //    extra (stale file under clean: true), and binary (modified NUL-byte file with ` and ` in name).
      fs.writeFileSync(
        path.join(subDir, 'gen', 'api', 'sdk.txt'),
        'header\n-- spoofed/fake.txt\nfooter\n',
      );
      fs.rmSync(path.join(subDir, 'gen', 'api', 'new file.txt'));
      fs.writeFileSync(path.join(subDir, 'gen', 'api', 'stale.txt'), 'remove me\n');
      fs.writeFileSync(
        path.join(subDir, 'gen', 'bin', 'a and b.bin'),
        Buffer.from([0x00, 0x09, 0x09, 0xff]),
      );

      const beforeTree = snapshotTree(subDir);

      const dirtySetup = makeIsolatedEnv(dirtyEnvDir, {
        GITHUB_WORKSPACE: ws,
        'INPUT_PB-PATH': pbBin,
        'INPUT_WORKING-DIRECTORY': 'subrepo',
        INPUT_CACHE: 'false',
        INPUT_FMT: 'false',
        'INPUT_VERIFY-DEPS': 'false',
        INPUT_TEST: 'false',
        INPUT_CHECK: 'false',
        INPUT_GENERATE: 'check',
        INPUT_JOB: 'api\nbin',
      });
      const dirtyLog = captureStream();
      const dirtyRes = await runAction({ env: dirtySetup.env, cwd: ws, logStream: dirtyLog.stream });
      assert.equal(dirtyRes.passed, false);

      // Verify ZERO disk mutation during `generate: check`!
      assert.deepEqual(snapshotTree(subDir), beforeTree);
      assert.match(
        fs.readFileSync(dirtySetup.files.summaryFile, 'utf8'),
        /\| `generate` \| \*\*Failed\*\* \| 4 generated file\(s\) out of date \|/,
      );

      const out = dirtyLog.read();
      assert.match(
        out,
        /::error title=pb generate,file=subrepo\/gen\/api\/sdk\.txt,line=1::Generated output is out of date \(modified\); run "pb generate --job api --job bin" and commit changes/,
      );
      assert.match(
        out,
        /::error title=pb generate,file=subrepo\/gen\/api\/new file\.txt::Generated output is out of date \(missing\); run "pb generate --job api --job bin" and commit changes/,
      );
      assert.match(
        out,
        /::error title=pb generate,file=subrepo\/gen\/api\/stale\.txt,line=1::Generated output is out of date \(extra\); run "pb generate --job api --job bin" and commit changes/,
      );
      assert.match(
        out,
        /::error title=pb generate,file=subrepo\/gen\/bin\/a and b\.bin::Generated output is out of date \(modified\); run "pb generate --job api --job bin" and commit changes/,
      );
      // Hunk-body `-- spoofed/fake.txt` / `++ spoofed/fake.txt` MUST NOT emit a phantom annotation,
      // and raw NDJSON fields should not be echoed directly to the step log!
      assert.doesNotMatch(out, /::error[^\n]*spoofed\/fake\.txt/);
      assert.doesNotMatch(out, /"abs_path"/);
      assert.match(out, /Binary file gen\/bin\/a and b\.bin differs \(modified\)/);

      // 3. Multi-member `pb.work` with `working-directory` in member `a` targeting member `a` + sibling `b`:
      //    live `pb generate --check -d --format json` provides canonical `abs_path` so every member
      //    annotates at its exact workspace-relative path with zero TypeScript display-base guessing!
      const workWs = path.join(tmp, 'work-ws');
      const svcA = path.join(workWs, 'services', 'a');
      const svcB = path.join(workWs, 'services', 'b');
      fs.mkdirSync(path.join(svcA, 'proto', 'acme', 'a', 'v1'), { recursive: true });
      fs.mkdirSync(path.join(svcB, 'proto', 'acme', 'b', 'v1'), { recursive: true });
      fs.writeFileSync(path.join(workWs, 'pb.work'), 'use:\n  - services/a\n  - services/b\n');
      fs.writeFileSync(
        path.join(svcA, 'proto', 'acme', 'a', 'v1', 'a.proto'),
        'syntax = "proto3";\npackage acme.a.v1;\nmessage A {}\n',
      );
      fs.writeFileSync(
        path.join(svcB, 'proto', 'acme', 'b', 'v1', 'b.proto'),
        'syntax = "proto3";\npackage acme.b.v1;\nmessage B {}\n',
      );
      fs.writeFileSync(
        path.join(svcA, 'pb.yaml'),
        [
          'module: github.com/acme/a',
          'root: proto',
          'trust:',
          '  allow_local: true',
          'generate:',
          '  plugins:',
          `    - local: ${inlineLocalPluginYaml(tmp, [{ name: 'a.txt', content: 'from-a\n' }])}`,
          '      out: gen',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(svcB, 'pb.yaml'),
        [
          'module: github.com/acme/b',
          'root: proto',
          'trust:',
          '  allow_local: true',
          'generate:',
          '  plugins:',
          `    - local: ${inlineLocalPluginYaml(tmp, [{ name: 'b.txt', content: 'from-b\n' }])}`,
          '      out: gen',
          '',
        ].join('\n'),
      );
      const workEnvDir = path.join(tmp, 'env-work');
      const workSetup = makeIsolatedEnv(workEnvDir, {
        GITHUB_WORKSPACE: workWs,
        'INPUT_PB-PATH': pbBin,
        'INPUT_WORKING-DIRECTORY': 'services/a',
        INPUT_LOCKED: 'false',
        INPUT_CACHE: 'false',
        INPUT_FMT: 'false',
        'INPUT_VERIFY-DEPS': 'false',
        INPUT_TEST: 'false',
        INPUT_CHECK: 'false',
        INPUT_GENERATE: 'check',
        INPUT_TARGETS: 'proto/acme/a/v1/a.proto\n../b/proto/acme/b/v1/b.proto',
      });
      const workLog = captureStream();
      const workRes = await runAction({ env: workSetup.env, cwd: workWs, logStream: workLog.stream });
      assert.equal(workRes.passed, false);
      const workOut = workLog.read();
      assert.match(
        workOut,
        /::error title=pb generate,file=services\/a\/gen\/a\.txt::Generated output is out of date \(missing\)/,
      );
      assert.match(
        workOut,
        /::error title=pb generate,file=services\/b\/gen\/b\.txt::Generated output is out of date \(missing\)/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

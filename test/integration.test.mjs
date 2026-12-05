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
      PATHEXT: process.env.PATHEXT ?? '',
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
${rootLine}lint:
  rulesets:
    - path: ${rulesPath}
      alias: local
  enable:
    - local:MESSAGE_PASCAL_CASE
breaking:
  rulesets:
    - path: ${rulesPath}
      alias: local
  enable:
    - local:NO_MESSAGE_DELETE
`;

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
            tag_name: 'v0.14.1',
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

  it('detects uncommitted codegen drift (including filenames with spaces and subrepo checkout) under generate: check', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-action-e2e-gen-'));
    try {
      const ws = path.join(tmp, 'workspace');
      const subrepo = path.join(ws, 'subrepo');
      fs.mkdirSync(path.join(subrepo, 'gen'), { recursive: true });
      fs.writeFileSync(path.join(subrepo, 'gen', 'sdk.txt'), 'v1\n');

      git(subrepo, ['init', '-b', 'main']);
      git(subrepo, ['add', '.']);
      git(subrepo, ['commit', '-m', 'feat: initial generated file']);

      let wantSdk = 'v1\n';
      let extraUntracked = false;
      const fakeExecPb = async (cmd, args, opts) => {
        if (args[0] === 'generate') {
          const cwd = opts?.cwd || subrepo;
          fs.writeFileSync(path.join(cwd, 'gen', 'sdk.txt'), wantSdk, 'utf8');
          if (extraUntracked) {
            fs.writeFileSync(path.join(cwd, 'gen', 'new file.txt'), 'untracked\n', 'utf8');
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return execCommand(cmd, args, opts);
      };

      const cleanSetup = makeIsolatedEnv(tmp, {
        GITHUB_WORKSPACE: ws,
        'INPUT_PB-PATH': pbBin,
        'INPUT_WORKING-DIRECTORY': 'subrepo',
        INPUT_CACHE: 'false',
        INPUT_FMT: 'false',
        'INPUT_VERIFY-DEPS': 'false',
        INPUT_TEST: 'false',
        INPUT_CHECK: 'false',
        INPUT_GENERATE: 'check',
      });
      const cleanLog = captureStream();
      const cleanRes = await runAction({
        env: cleanSetup.env,
        cwd: ws,
        logStream: cleanLog.stream,
        execPbImpl: fakeExecPb,
      });
      assert.equal(cleanRes.passed, true, `Unexpected clean failure:\n${cleanLog.read()}`);

      wantSdk = 'v2\n';
      extraUntracked = true;
      const dirtySetup = makeIsolatedEnv(tmp, {
        GITHUB_WORKSPACE: ws,
        'INPUT_PB-PATH': pbBin,
        'INPUT_WORKING-DIRECTORY': 'subrepo',
        INPUT_CACHE: 'false',
        INPUT_FMT: 'false',
        'INPUT_VERIFY-DEPS': 'false',
        INPUT_TEST: 'false',
        INPUT_CHECK: 'false',
        INPUT_GENERATE: 'check',
      });
      const dirtyLog = captureStream();
      const dirtyRes = await runAction({
        env: dirtySetup.env,
        cwd: ws,
        logStream: dirtyLog.stream,
        execPbImpl: fakeExecPb,
      });
      assert.equal(dirtyRes.passed, false);
      const out = dirtyLog.read();
      assert.match(
        out,
        /::error title=pb generate,file=subrepo\/gen\/sdk\.txt::Generated output is out of date/,
      );
      assert.match(
        out,
        /::error title=pb generate,file=subrepo\/gen\/new file\.txt::Generated output is out of date/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

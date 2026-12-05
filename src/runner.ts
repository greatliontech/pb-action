import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  StageOutcome,
  emitFindingAnnotations,
  emitStderrCompilerAnnotations,
  normalizeWorkspacePath,
  parseCheckNdjson,
  parseFmtUnifiedDiff,
  renderStepSummary,
} from './annotations.js';
import { prepareEphemeralGitHubNetrc } from './auth.js';
import {
  discoverGovernedProject,
  hasApplicableRuleTests,
  resolveCheckInvocation,
  resolveFmtArguments,
} from './baseline.js';
import { configureAndRestorePbCache } from './cache.js';
import {
  appendStepSummary,
  error,
  getBooleanInput,
  getInput,
  getMultilineInput,
  group,
  info,
  setOutput,
  setSecret,
} from './core.js';
import { execCommand } from './exec.js';
import { resolveAndInstallPb } from './install.js';

export type GenerateMode = 'none' | 'run' | 'check';

export interface ActionConfig {
  version: string;
  pbPathInput: string;
  setupOnly: boolean;
  workingDirectory: string;
  configPath: string;
  includeDirs: string[];
  targets: string[];
  locked: boolean;
  cache: boolean;
  fmt: boolean;
  verifyDeps: boolean;
  test: boolean;
  check: boolean;
  against: string;
  generate: GenerateMode;
  jobs: string[];
  runner: string;
  token: string;
}

export interface RunActionOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  homeDir?: string;
  logStream?: NodeJS.WritableStream;
  restoreCacheImpl?: (
    paths: string[],
    primaryKey: string,
    restoreKeys?: string[],
  ) => Promise<string | undefined>;
  execPbImpl?: typeof execCommand;
}

export interface RunActionResult {
  passed: boolean;
  version: string;
  pbPath: string;
  cacheHit: boolean;
  errorsCount: number;
  warningsCount: number;
  stages: StageOutcome[];
}

const VALID_RUNNERS = new Set(['', 'auto', 'native', 'docker', 'podman']);

export function parseActionConfig(env: NodeJS.ProcessEnv = process.env): ActionConfig {
  const generateRaw = (getInput('generate', env) || 'none').toLowerCase();
  if (generateRaw !== 'none' && generateRaw !== 'run' && generateRaw !== 'check') {
    throw new Error(
      `Invalid value "${generateRaw}" for input "generate" (expected "none", "run", or "check")`,
    );
  }
  const runnerRaw = getInput('runner', env).toLowerCase();
  if (!VALID_RUNNERS.has(runnerRaw)) {
    throw new Error(
      `Invalid value "${runnerRaw}" for input "runner" (expected "auto", "native", "docker", or "podman")`,
    );
  }

  return {
    version: getInput('version', env) || 'latest',
    pbPathInput: getInput('pb-path', env),
    setupOnly: getBooleanInput('setup-only', false, env),
    workingDirectory: getInput('working-directory', env) || '.',
    configPath: getInput('config', env),
    includeDirs: getMultilineInput('include', env),
    targets: getMultilineInput('targets', env),
    locked: getBooleanInput('locked', true, env),
    cache: getBooleanInput('cache', true, env),
    fmt: getBooleanInput('fmt', true, env),
    verifyDeps: getBooleanInput('verify-deps', true, env),
    test: getBooleanInput('test', true, env),
    check: getBooleanInput('check', true, env),
    against: getInput('against', env) || 'auto',
    generate: generateRaw,
    jobs: getMultilineInput('job', env),
    runner: runnerRaw,
    token: getInput('token', env),
  };
}

function buildWorldFlags(cfg: ActionConfig): string[] {
  const flags: string[] = [];
  if (cfg.locked) {
    flags.push('--locked');
  }
  if (cfg.configPath !== '') {
    flags.push('--config', cfg.configPath);
  }
  for (const inc of cfg.includeDirs) {
    flags.push('-I', inc);
  }
  return flags;
}

export interface GitFileState {
  xy: string;
  digest: string;
}

export function parseGitPorcelainZ(
  porcelainZStdout: string,
  workspaceDir: string,
): Map<string, GitFileState> {
  const map = new Map<string, GitFileState>();
  const tokens = porcelainZStdout.split('\0');
  let i = 0;

  while (i < tokens.length) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) {
      i++;
      continue;
    }
    const xy = entry.slice(0, 2);
    const repoRelPath = entry.slice(3);
    // In `git status --porcelain=v1 -z`, renames and copies emit `XY <newPath>\0<oldPath>\0`.
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 2;
    } else {
      i += 1;
    }

    const fullPath = path.resolve(workspaceDir, repoRelPath);
    let digest = 'MISSING';
    try {
      const st = fs.lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        digest = `SYMLINK:${fs.readlinkSync(fullPath)}`;
      } else if (st.isFile()) {
        digest = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
      } else {
        digest = `MODE:${st.mode}`;
      }
    } catch {
      digest = 'MISSING';
    }
    map.set(repoRelPath.replace(/\\/g, '/'), { xy: xy.trim() || 'M', digest });
  }

  return map;
}

async function resolveGitTopLevel(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const revRes = await execCommand('git', ['rev-parse', '--show-toplevel'], { cwd, env });
  if (revRes.exitCode !== 0 || revRes.stdout.trim() === '') {
    throw new Error(
      `generate: check requires a Git working tree ("git rev-parse --show-toplevel" exited ${revRes.exitCode}): ${revRes.stderr.trim()}`,
    );
  }
  return path.resolve(revRes.stdout.trim());
}

async function captureGitWorkingTreeSnapshot(
  gitTopLevel: string,
  env: NodeJS.ProcessEnv,
): Promise<Map<string, GitFileState>> {
  const statusRes = await execCommand(
    'git',
    ['status', '--porcelain=v1', '-uall', '-z'],
    { cwd: gitTopLevel, env },
  );
  if (statusRes.exitCode !== 0) {
    throw new Error(
      `generate: check requires a Git working tree ("git status" exited ${statusRes.exitCode}): ${statusRes.stderr.trim()}`,
    );
  }
  return parseGitPorcelainZ(statusRes.stdout, gitTopLevel);
}

export function diffGitSnapshots(
  before: Map<string, GitFileState>,
  after: Map<string, GitFileState>,
): { path: string; status: string }[] {
  const changed: { path: string; status: string }[] = [];
  const allPaths = new Set<string>([...before.keys(), ...after.keys()]);

  for (const p of Array.from(allPaths).sort()) {
    const prev = before.get(p);
    const curr = after.get(p);
    if (!prev && curr) {
      changed.push({ path: p, status: curr.xy });
    } else if (prev && !curr) {
      // For example, a pre-existing untracked file removed by `generate.clean: true` or reverted to HEAD.
      changed.push({ path: p, status: 'D' });
    } else if (prev && curr && (prev.xy !== curr.xy || prev.digest !== curr.digest)) {
      changed.push({ path: p, status: curr.xy });
    }
  }

  return changed;
}

export async function runAction(options: RunActionOptions = {}): Promise<RunActionResult> {
  const env = options.env ?? process.env;
  const stream = options.logStream ?? process.stdout;
  const cfg = parseActionConfig(env);

  if (cfg.token) {
    setSecret(cfg.token, stream);
  }

  const workspaceDir = path.resolve(env.GITHUB_WORKSPACE || options.cwd || process.cwd());
  const workingDir = path.resolve(workspaceDir, cfg.workingDirectory);
  if (!fs.existsSync(workingDir) || !fs.statSync(workingDir).isDirectory()) {
    throw new Error(`working-directory "${workingDir}" does not exist or is not a directory`);
  }

  const installed = await group(
    'Install pb',
    () =>
      resolveAndInstallPb({
        version: cfg.version,
        pbPathInput: cfg.pbPathInput,
        workspaceDir,
        token: cfg.token,
        env,
        platform: options.platform,
        arch: options.arch,
        logStream: stream,
      }),
    stream,
  );

  setOutput('version', installed.version, env);
  setOutput('pb-path', installed.pbPath, env);

  const cacheState = await group(
    'Configure PBCACHE',
    () =>
      configureAndRestorePbCache({
        enabled: cfg.cache,
        workspaceDir,
        workingDir,
        configPath: cfg.configPath,
        env,
        platform: options.platform,
        arch: options.arch,
        homeDir: options.homeDir,
        logStream: stream,
        restoreImpl: options.restoreCacheImpl,
      }),
    stream,
  );

  setOutput('cache-hit', cacheState.cacheHit ? 'true' : 'false', env);

  const stages: StageOutcome[] = [];
  let errorsCount = 0;
  let warningsCount = 0;

  if (cfg.setupOnly) {
    stages.push({
      stage: 'setup-only',
      status: 'passed',
      detail: `Installed pb ${installed.version} at ${installed.pbPath}`,
    });
    setOutput('errors-count', '0', env);
    setOutput('warnings-count', '0', env);
    appendStepSummary(renderStepSummary(installed.version, stages, 0, 0), env);
    return {
      passed: true,
      version: installed.version,
      pbPath: installed.pbPath,
      cacheHit: cacheState.cacheHit,
      errorsCount: 0,
      warningsCount: 0,
      stages,
    };
  }

  const governed = discoverGovernedProject(
    workingDir,
    workspaceDir,
    cfg.configPath,
    cfg.includeDirs,
  );

  const netrcHandle = prepareEphemeralGitHubNetrc({
    token: cfg.token,
    env,
    homeDir: options.homeDir,
    platform: options.platform,
  });

  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    ...netrcHandle.envOverrides,
  };

  const execPb = options.execPbImpl ?? execCommand;
  let overallPassed = true;

  try {
    // Stage 1: pb fmt --check -d
    if (cfg.fmt) {
      await group(
        'pb fmt --check -d',
        async () => {
          const fmtTargets = resolveFmtArguments(
            governed,
            workingDir,
            cfg.includeDirs,
            cfg.targets,
          );
          const fmtRes = await execPb(
            installed.pbPath,
            ['fmt', '--check', '-d', ...fmtTargets],
            { cwd: workingDir, env: childEnv, stdoutStream: stream, stderrStream: stream },
          );
          if (fmtRes.exitCode === 0) {
            stages.push({ stage: 'fmt', status: 'passed', detail: 'Canonical formatting verified' });
            return;
          }
          overallPassed = false;
          const unformatted = parseFmtUnifiedDiff(fmtRes.stdout);
          for (const item of unformatted) {
            // `pb fmt -d` paths are relative to workingDir (or explicit fmtTargets).
            const relFile = normalizeWorkspacePath(item.path, workingDir, workspaceDir);
            error(
              'File is not canonically formatted (run "pb fmt -w")',
              { title: 'pb fmt', file: relFile, line: item.line },
              stream,
            );
          }
          if (unformatted.length === 0) {
            const diagCount =
              fmtRes.stderr.trim() !== ''
                ? emitStderrCompilerAnnotations(
                    fmtRes.stderr,
                    workingDir,
                    workspaceDir,
                    stream,
                    governed.protoSourceRoots,
                  )
                : 0;
            if (diagCount === 0) {
              error(
                fmtRes.stderr.trim() || `pb fmt exited with code ${fmtRes.exitCode}`,
                { title: 'pb fmt' },
                stream,
              );
            }
          }
          stages.push({
            stage: 'fmt',
            status: 'failed',
            detail:
              unformatted.length > 0
                ? `${unformatted.length} unformatted file(s)`
                : fmtRes.stderr.trim().split(/\r?\n/)[0] || `Exited with code ${fmtRes.exitCode}`,
          });
        },
        stream,
      );
    }

    // Stage 2: pb dep tidy / download / verify
    let depsFailed = false;
    if (cfg.verifyDeps) {
      if (!governed.hasManifest || cfg.configPath !== '') {
        const reason =
          cfg.configPath !== ''
            ? 'Skipped (explicit --config override)'
            : 'Skipped (manifest-free workspace)';
        stages.push({ stage: 'verify-deps', status: 'skipped', detail: reason });
      } else {
        await group(
          'pb dep tidy / download / verify',
          async () => {
            if (cfg.locked) {
              const tidyRes = await execPb(
                installed.pbPath,
                ['dep', 'tidy', '--locked'],
                { cwd: workingDir, env: childEnv, stdoutStream: stream, stderrStream: stream },
              );
              if (tidyRes.exitCode !== 0) {
                depsFailed = true;
                overallPassed = false;
                error(
                  tidyRes.stderr.trim() || 'pb.yaml or pb.lock is out of sync (run "pb dep tidy")',
                  { title: 'pb dep tidy' },
                  stream,
                );
                stages.push({
                  stage: 'verify-deps',
                  status: 'failed',
                  detail: 'pb dep tidy --locked failed',
                });
                return;
              }
            }

            const dlArgs = cfg.locked ? ['dep', 'download', '--locked'] : ['dep', 'download'];
            const dlRes = await execPb(installed.pbPath, dlArgs, {
              cwd: workingDir,
              env: childEnv,
              stdoutStream: stream,
              stderrStream: stream,
            });
            if (dlRes.exitCode !== 0) {
              depsFailed = true;
              overallPassed = false;
              error(
                dlRes.stderr.trim() || 'pb dep download failed',
                { title: 'pb dep download' },
                stream,
              );
              stages.push({
                stage: 'verify-deps',
                status: 'failed',
                detail: `pb ${dlArgs.join(' ')} failed`,
              });
              return;
            }

            const verRes = await execPb(installed.pbPath, ['dep', 'verify'], {
              cwd: workingDir,
              env: childEnv,
              stdoutStream: stream,
              stderrStream: stream,
            });
            if (verRes.exitCode !== 0) {
              depsFailed = true;
              overallPassed = false;
              error(
                verRes.stderr.trim() || 'pb dep verify failed',
                { title: 'pb dep verify' },
                stream,
              );
              stages.push({
                stage: 'verify-deps',
                status: 'failed',
                detail: 'pb dep verify failed',
              });
              return;
            }

            stages.push({
              stage: 'verify-deps',
              status: 'passed',
              detail: cfg.locked
                ? 'Lockfile synchronized and all dependencies/provenance verified'
                : 'Dependencies downloaded and verified',
            });
          },
          stream,
        );
      }
    }

    // Stages 3-5 depend on world loading (skip if verify-deps failed).
    if (!depsFailed) {
      // Stage 3: pb test (only when *_test.proto or *.test.yaml rule suites exist, as `pb test`
      // fails closed with exit 1 when zero rule test fixtures are present).
      if (cfg.test) {
        if (!hasApplicableRuleTests(governed, workingDir, cfg.targets)) {
          stages.push({
            stage: 'test',
            status: 'skipped',
            detail: 'Skipped (no *_test.proto or *.test.yaml rule suites found)',
          });
        } else {
          await group(
            'pb test',
            async () => {
              const testArgs = ['test', ...buildWorldFlags(cfg), ...cfg.targets];
              const testRes = await execPb(installed.pbPath, testArgs, {
                cwd: workingDir,
                env: childEnv,
                stdoutStream: stream,
                stderrStream: stream,
              });
              if (testRes.exitCode === 0) {
                stages.push({
                  stage: 'test',
                  status: 'passed',
                  detail: testRes.stdout.trim() || 'ok',
                });
                return;
              }
              overallPassed = false;
              const emitted = emitStderrCompilerAnnotations(
                testRes.stderr,
                workingDir,
                workspaceDir,
                stream,
                governed.protoSourceRoots,
              );
              if (emitted === 0) {
                error(testRes.stderr.trim() || 'pb test failed', { title: 'pb test' }, stream);
              }
              stages.push({
                stage: 'test',
                status: 'failed',
                detail:
                  testRes.stderr.trim().split(/\r?\n/)[0] ||
                  `Exited with code ${testRes.exitCode}`,
              });
            },
            stream,
          );
        }
      }

      // Stage 4: pb check / pb lint
      if (cfg.check) {
        const checkCmd = resolveCheckInvocation({
          againstInput: cfg.against,
          workingDir,
          workspaceDir,
          configPath: cfg.configPath,
          includeDirs: cfg.includeDirs,
          env,
        });
        const checkLabel = checkCmd.against
          ? `pb ${checkCmd.subcommand} --against ${checkCmd.against}`
          : `pb ${checkCmd.subcommand}`;

        await group(
          checkLabel,
          async () => {
            const args = [checkCmd.subcommand, '--format', 'json', ...buildWorldFlags(cfg)];
            if (checkCmd.against) {
              args.push('--against', checkCmd.against);
            }
            args.push(...cfg.targets);

            const checkRes = await execPb(installed.pbPath, args, {
              cwd: workingDir,
              env: childEnv,
            });
            if (checkRes.stderr.trim() !== '') {
              info(checkRes.stderr.trimEnd(), stream);
            }

            const parsed = parseCheckNdjson(checkRes.stdout);
            errorsCount = parsed.errorsCount;
            warningsCount = parsed.warningsCount;
            emitFindingAnnotations(
              parsed.findings,
              workingDir,
              workspaceDir,
              stream,
              governed.protoSourceRoots,
            );

            if (checkRes.exitCode === 0) {
              const detail =
                warningsCount > 0
                  ? `0 errors, ${warningsCount} warning(s)${checkCmd.against ? ` (against ${checkCmd.against})` : ''}`
                  : `0 findings${checkCmd.against ? ` (against ${checkCmd.against})` : ''}`;
              stages.push({ stage: checkCmd.subcommand, status: 'passed', detail });
              return;
            }

            overallPassed = false;
            if (parsed.findings.length === 0 && checkRes.stderr.trim() !== '') {
              const diagCount = emitStderrCompilerAnnotations(
                checkRes.stderr,
                workingDir,
                workspaceDir,
                stream,
                governed.protoSourceRoots,
              );
              if (diagCount === 0) {
                error(checkRes.stderr.trim(), { title: `pb ${checkCmd.subcommand}` }, stream);
              }
            }
            const detail =
              parsed.findings.length > 0
                ? `${errorsCount} error(s), ${warningsCount} warning(s)`
                : checkRes.stderr.trim().split(/\r?\n/)[0] ||
                  `Exited with code ${checkRes.exitCode}`;
            stages.push({ stage: checkCmd.subcommand, status: 'failed', detail });
          },
          stream,
        );
      }

      // Stage 5: pb generate (run | check)
      if (cfg.generate !== 'none') {
        await group(
          `pb generate (${cfg.generate})`,
          async () => {
            const gitTopLevel =
              cfg.generate === 'check'
                ? await resolveGitTopLevel(workingDir, childEnv)
                : undefined;
            const beforeSnap =
              cfg.generate === 'check' && gitTopLevel
                ? await captureGitWorkingTreeSnapshot(gitTopLevel, childEnv)
                : undefined;

            const jobList = cfg.jobs.length > 0 ? cfg.jobs : [''];
            for (const jobName of jobList) {
              const genArgs = ['generate', ...buildWorldFlags(cfg)];
              if (jobName !== '') {
                genArgs.push('--job', jobName);
              }
              if (cfg.runner !== '') {
                genArgs.push('--runner', cfg.runner);
              }
              genArgs.push(...cfg.targets);

              const genRes = await execPb(installed.pbPath, genArgs, {
                cwd: workingDir,
                env: childEnv,
                stdoutStream: stream,
                stderrStream: stream,
              });
              if (genRes.exitCode !== 0) {
                overallPassed = false;
                const diagCount = emitStderrCompilerAnnotations(
                  genRes.stderr,
                  workingDir,
                  workspaceDir,
                  stream,
                  governed.protoSourceRoots,
                );
                if (diagCount === 0) {
                  error(
                    genRes.stderr.trim() ||
                      `pb generate${jobName ? ` --job ${jobName}` : ''} failed`,
                    { title: 'pb generate' },
                    stream,
                  );
                }
                stages.push({
                  stage: 'generate',
                  status: 'failed',
                  detail:
                    genRes.stderr.trim().split(/\r?\n/)[0] ||
                    `Exited with code ${genRes.exitCode}`,
                });
                return;
              }
            }

            if (cfg.generate === 'check' && beforeSnap && gitTopLevel) {
              const afterSnap = await captureGitWorkingTreeSnapshot(gitTopLevel, childEnv);
              const drifted = diffGitSnapshots(beforeSnap, afterSnap);

              if (drifted.length > 0) {
                overallPassed = false;
                const diffOut = await execCommand('git', ['diff', '--no-ext-diff'], {
                  cwd: gitTopLevel,
                  env: childEnv,
                });
                if (diffOut.stdout.trim() !== '') {
                  info(diffOut.stdout.trimEnd(), stream);
                }
                for (const entry of drifted) {
                  const fileAnnot = normalizeWorkspacePath(
                    entry.path,
                    gitTopLevel,
                    workspaceDir,
                  );
                  error(
                    `Generated output is out of date (${entry.status}); run "pb generate" and commit changes`,
                    { title: 'pb generate', file: fileAnnot },
                    stream,
                  );
                }
                stages.push({
                  stage: 'generate',
                  status: 'failed',
                  detail: `${drifted.length} generated file(s) out of date`,
                });
                return;
              }
              stages.push({
                stage: 'generate',
                status: 'passed',
                detail: 'Generated outputs match committed Git tree',
              });
              return;
            }

            stages.push({
              stage: 'generate',
              status: 'passed',
              detail:
                cfg.jobs.length > 0
                  ? `Completed job(s): ${cfg.jobs.join(', ')}`
                  : 'Completed code generation',
            });
          },
          stream,
        );
      }
    }
  } finally {
    netrcHandle.cleanup();
  }

  setOutput('errors-count', String(errorsCount), env);
  setOutput('warnings-count', String(warningsCount), env);
  appendStepSummary(renderStepSummary(installed.version, stages, errorsCount, warningsCount), env);

  return {
    passed: overallPassed,
    version: installed.version,
    pbPath: installed.pbPath,
    cacheHit: cacheState.cacheHit,
    errorsCount,
    warningsCount,
    stages,
  };
}

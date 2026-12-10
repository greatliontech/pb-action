import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  StageOutcome,
  emitFindingAnnotations,
  emitStderrCompilerAnnotations,
  normalizeWorkspacePath,
  parseCheckNdjson,
  parseFmtUnifiedDiff,
  parseGenerateDriftNdjson,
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
            const relFile = normalizeWorkspacePath(item.path, workingDir, workspaceDir, [], true);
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
        const isCheck = cfg.generate === 'check';
        const genGroupTitle = isCheck ? 'pb generate --check -d --format json' : 'pb generate';
        await group(
          genGroupTitle,
          async () => {
            const genArgs = ['generate'];
            if (isCheck) {
              genArgs.push('--check', '-d', '--format', 'json');
            }
            genArgs.push(...buildWorldFlags(cfg));
            for (const jobName of cfg.jobs) {
              genArgs.push('--job', jobName);
            }
            if (cfg.runner !== '') {
              genArgs.push('--runner', cfg.runner);
            }
            genArgs.push(...cfg.targets);

            const genRes = await execPb(installed.pbPath, genArgs, {
              cwd: workingDir,
              env: childEnv,
              stdoutStream: isCheck ? undefined : stream,
              stderrStream: stream,
            });

            if (genRes.exitCode === 0) {
              if (isCheck) {
                stages.push({
                  stage: 'generate',
                  status: 'passed',
                  detail:
                    cfg.jobs.length > 0
                      ? `Generated outputs match disk (job(s): ${cfg.jobs.join(', ')})`
                      : 'Generated outputs match disk',
                });
              } else {
                stages.push({
                  stage: 'generate',
                  status: 'passed',
                  detail:
                    cfg.jobs.length > 0
                      ? `Completed job(s): ${cfg.jobs.join(', ')}`
                      : 'Completed code generation',
                });
              }
              return;
            }

            overallPassed = false;
            if (isCheck) {
              const drifted = parseGenerateDriftNdjson(genRes.stdout);
              if (drifted.length > 0) {
                const remediationCmd =
                  cfg.jobs.length > 0
                    ? `pb generate ${cfg.jobs.map((j) => `--job ${j}`).join(' ')}`
                    : 'pb generate';
                for (const entry of drifted) {
                  if (entry.diff) {
                    info(entry.diff.trimEnd(), stream);
                  } else if (entry.binary) {
                    info(
                      `Binary file ${entry.path || entry.abs_path} differs (${entry.kind})`,
                      stream,
                    );
                  }
                  const fileAnnot = normalizeWorkspacePath(
                    entry.abs_path || entry.path,
                    workingDir,
                    workspaceDir,
                    [],
                    true,
                  );
                  error(
                    `Generated output is out of date (${entry.kind}); run "${remediationCmd}" and commit changes`,
                    { title: 'pb generate', file: fileAnnot, line: entry.line },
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
              if (genRes.stdout.trim() !== '') {
                info(genRes.stdout.trimEnd(), stream);
              }
            }

            const diagCount =
              genRes.stderr.trim() !== ''
                ? emitStderrCompilerAnnotations(
                    genRes.stderr,
                    workingDir,
                    workspaceDir,
                    stream,
                    governed.protoSourceRoots,
                  )
                : 0;
            const fallbackMsg = genRes.stderr.trim() || (isCheck ? genRes.stdout.trim() : '');
            if (diagCount === 0) {
              const jobSuffix =
                cfg.jobs.length > 0
                  ? ` ${cfg.jobs.map((j) => `--job ${j}`).join(' ')}`
                  : '';
              error(
                fallbackMsg || `pb generate${jobSuffix} failed`,
                { title: 'pb generate' },
                stream,
              );
            }
            stages.push({
              stage: 'generate',
              status: 'failed',
              detail:
                fallbackMsg.split(/\r?\n/)[0] ||
                `Exited with code ${genRes.exitCode}`,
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

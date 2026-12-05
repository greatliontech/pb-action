import * as fs from 'node:fs';
import * as path from 'node:path';

import { isPathWithinOrEqual, realpathBestEffort } from './core.js';

export interface GovernedProject {
  hasManifest: boolean;
  /** Governing resolution root (pb.work directory, pb.yaml directory, or workingDir in manifest-free mode). */
  resolutionRootDir: string;
  /** Governed pb.yaml manifest file(s) active for this invocation. */
  manifestFiles: string[];
  /** Ordered proto source roots (<manifestDir>/<root>, -I dirs, etc.) for logical import-path resolution. */
  protoSourceRoots: string[];
  /** Directories searched for paired *.rules.yaml + (*_test.proto | *.test.yaml) rule suites. */
  testSearchDirs: string[];
}

export interface ResolveAgainstOptions {
  againstInput: string;
  workingDir: string;
  workspaceDir: string;
  configPath?: string;
  includeDirs?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedCheckCommand {
  subcommand: 'check' | 'lint';
  against?: string;
}

const PR_EVENTS = new Set(['pull_request', 'pull_request_target', 'merge_group']);
const SKIPPED_WALK_DIRS = new Set(['.git', 'node_modules', 'vendor']);

export function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let doubleEscaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (doubleEscaped) {
        doubleEscaped = false;
      } else if (ch === '\\') {
        doubleEscaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parsePbWorkUseDirs(workContent: string, workDir: string): string[] {
  const dirs: string[] = [];
  const lines = workContent.split(/\r?\n/);
  let inBlockUse = false;
  let inFlowUse = false;
  let flowBuf = '';

  const pushFlowItems = (inner: string): void => {
    for (const part of inner.split(',')) {
      const val = unquoteYamlScalar(part);
      if (val) {
        dirs.push(realpathBestEffort(path.resolve(workDir, val)));
      }
    }
  };

  for (const rawLine of lines) {
    const line = stripYamlComment(rawLine);
    if (!line.trim()) {
      continue;
    }

    if (inFlowUse) {
      const closeIdx = line.indexOf(']');
      if (closeIdx >= 0) {
        flowBuf += ' ' + line.slice(0, closeIdx);
        pushFlowItems(flowBuf);
        inFlowUse = false;
        flowBuf = '';
      } else {
        flowBuf += ' ' + line;
      }
      continue;
    }

    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      if (trimmed === 'use:' || trimmed.startsWith('use:')) {
        const rest = trimmed.slice('use:'.length).trim();
        if (rest.startsWith('[')) {
          const closeIdx = rest.indexOf(']');
          if (closeIdx >= 0) {
            pushFlowItems(rest.slice(1, closeIdx));
            inBlockUse = false;
          } else {
            inFlowUse = true;
            flowBuf = rest.slice(1);
            inBlockUse = false;
          }
        } else if (rest !== '' && rest !== 'null' && rest !== '~') {
          dirs.push(realpathBestEffort(path.resolve(workDir, unquoteYamlScalar(rest))));
          inBlockUse = false;
        } else {
          inBlockUse = rest === '';
        }
      } else {
        inBlockUse = false;
      }
      continue;
    }

    if (inBlockUse && trimmed.startsWith('-')) {
      const val = unquoteYamlScalar(trimmed.slice(1));
      if (val) {
        dirs.push(realpathBestEffort(path.resolve(workDir, val)));
      }
    }
  }

  return dirs;
}

export interface ManifestInspection {
  hasModule: boolean;
  rootSubdir: string;
  hasBreakingSection: boolean;
  hasExplicitAgainst: boolean;
}

export function inspectManifest(yamlContent: string): ManifestInspection {
  const lines = yamlContent.split(/\r?\n/);
  let hasModule = false;
  let rootSubdir = '.';
  let inBreaking = false;
  let hasBreakingSection = false;
  let hasExplicitAgainst = false;
  let breakingChildIndent: number | undefined;

  for (const rawLine of lines) {
    const line = stripYamlComment(rawLine);
    if (!line.trim()) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      inBreaking = false;
      breakingChildIndent = undefined;

      if (/^module\s*:/.test(trimmed)) {
        const val = unquoteYamlScalar(trimmed.replace(/^module\s*:/, ''));
        if (val !== '' && val !== 'null' && val !== '~') {
          hasModule = true;
        }
        continue;
      }

      if (/^root\s*:/.test(trimmed)) {
        const val = unquoteYamlScalar(trimmed.replace(/^root\s*:/, ''));
        if (val !== '' && val !== 'null' && val !== '~') {
          rootSubdir = val;
        }
        continue;
      }

      if (trimmed === 'breaking:' || /^breaking\s*:/.test(trimmed)) {
        const rest = trimmed.replace(/^breaking\s*:/, '').trim();
        if (rest === 'null' || rest === '~') {
          continue;
        }
        hasBreakingSection = true;
        if (rest.startsWith('{') && rest.endsWith('}')) {
          const inner = rest.slice(1, -1);
          let depth = 0;
          let segStart = 0;
          const segments: string[] = [];
          for (let i = 0; i < inner.length; i++) {
            const ch = inner[i];
            if (ch === '{' || ch === '[') depth++;
            else if (ch === '}' || ch === ']') depth--;
            else if (ch === ',' && depth === 0) {
              segments.push(inner.slice(segStart, i));
              segStart = i + 1;
            }
          }
          segments.push(inner.slice(segStart));
          for (const seg of segments) {
            const s = seg.trim();
            if (/^against\s*:/.test(s)) {
              const againstVal = unquoteYamlScalar(s.replace(/^against\s*:/, ''));
              if (againstVal !== '' && againstVal !== 'null' && againstVal !== '~') {
                hasExplicitAgainst = true;
              }
            }
          }
        } else {
          inBreaking = true;
        }
      }
      continue;
    }

    if (inBreaking) {
      if (breakingChildIndent === undefined) {
        breakingChildIndent = indent;
      }
      if (indent === breakingChildIndent && /^against\s*:/.test(trimmed)) {
        const val = unquoteYamlScalar(trimmed.replace(/^against\s*:/, ''));
        if (val !== '' && val !== 'null' && val !== '~') {
          hasExplicitAgainst = true;
        }
      }
    }
  }

  return { hasModule, rootSubdir, hasBreakingSection, hasExplicitAgainst };
}

export function inspectManifestBreaking(yamlContent: string): {
  hasBreakingSection: boolean;
  hasExplicitAgainst: boolean;
} {
  const { hasBreakingSection, hasExplicitAgainst } = inspectManifest(yamlContent);
  return { hasBreakingSection, hasExplicitAgainst };
}

function resolveManifestProtoRoots(manifestPath: string): string[] {
  const manifestDir = realpathBestEffort(path.dirname(manifestPath));
  try {
    const content = fs.readFileSync(manifestPath, 'utf8');
    const { rootSubdir } = inspectManifest(content);
    if (rootSubdir && rootSubdir !== '.') {
      const subRoot = realpathBestEffort(path.resolve(manifestDir, rootSubdir));
      return [subRoot, manifestDir];
    }
  } catch {
    // Fall back to manifest directory if unreadable.
  }
  return [manifestDir];
}

function dedupeStrings(items: readonly string[]): string[] {
  const out: string[] = [];
  for (const x of items) {
    if (!out.includes(x)) {
      out.push(x);
    }
  }
  return out;
}

export function discoverGovernedProject(
  workingDir: string,
  workspaceDir: string,
  configPath: string = '',
  includeDirs: readonly string[] = [],
): GovernedProject {
  const realWorkDir = realpathBestEffort(workingDir);
  const realWorkspace = realpathBestEffort(workspaceDir);
  const resolvedIncludes = includeDirs.map((inc) =>
    realpathBestEffort(path.resolve(realWorkDir, inc)),
  );

  if (configPath.trim() !== '') {
    const explicitCfg = realpathBestEffort(path.resolve(realWorkDir, configPath.trim()));
    const exists = fs.existsSync(explicitCfg) && fs.statSync(explicitCfg).isFile();
    const cfgDir = path.dirname(explicitCfg);

    let cfgHasModule = false;
    if (exists) {
      try {
        cfgHasModule = inspectManifest(fs.readFileSync(explicitCfg, 'utf8')).hasModule;
      } catch {
        cfgHasModule = false;
      }
    }

    // Matching `pb`'s `schema.LoadWorld`: `--config` enters standalone module mode (`RootDir = cfgDir`)
    // only when `includeDirs` is empty and the config declares `module:`; otherwise (`-I` + `--config`,
    // or a policy-only `--config` without `module:`) `pb` runs in manifest-free mode anchored at `workingDir`.
    if (includeDirs.length === 0 && cfgHasModule) {
      const protoRoots = exists ? resolveManifestProtoRoots(explicitCfg) : [realWorkDir];
      return {
        hasManifest: exists,
        resolutionRootDir: cfgDir,
        manifestFiles: exists ? [explicitCfg] : [],
        protoSourceRoots: dedupeStrings([...protoRoots, realWorkDir]),
        testSearchDirs: dedupeStrings([cfgDir, ...protoRoots]),
      };
    }

    return {
      hasManifest: exists,
      resolutionRootDir: realWorkDir,
      manifestFiles: exists ? [explicitCfg] : [],
      protoSourceRoots: dedupeStrings([...resolvedIncludes, realWorkDir]),
      testSearchDirs: dedupeStrings([realWorkDir, ...resolvedIncludes, cfgDir]),
    };
  }

  if (includeDirs.length > 0) {
    return {
      hasManifest: false,
      resolutionRootDir: realWorkDir,
      manifestFiles: [],
      protoSourceRoots: dedupeStrings([...resolvedIncludes, realWorkDir]),
      testSearchDirs: dedupeStrings([realWorkDir, ...resolvedIncludes]),
    };
  }

  // Walk from workingDir up to workspaceDir looking for pb.work or pb.yaml.
  // Stop immediately when pb.work is encountered (matching `pb`'s `config.DiscoverRoot` so an
  // ancestor pb.yaml above pb.work is never treated as a workspace member).
  let current = realWorkDir;
  let nearestManifest: string | undefined;
  let nearestWork: string | undefined;

  while (true) {
    const workCand = path.join(current, 'pb.work');
    if (fs.existsSync(workCand) && fs.statSync(workCand).isFile()) {
      nearestWork = workCand;
      break;
    }
    const modCand = path.join(current, 'pb.yaml');
    if (!nearestManifest && fs.existsSync(modCand) && fs.statSync(modCand).isFile()) {
      nearestManifest = modCand;
    }
    if (current === realWorkspace) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current || !isPathWithinOrEqual(parent, realWorkspace)) {
      break;
    }
    current = parent;
  }

  if (nearestWork) {
    const workRootDir = realpathBestEffort(path.dirname(nearestWork));
    let useDirs: string[] = [];
    try {
      const workBytes = fs.readFileSync(nearestWork, 'utf8');
      useDirs = parsePbWorkUseDirs(workBytes, workRootDir);
    } catch {
      useDirs = [];
    }

    const allMemberManifests = useDirs
      .map((d) => path.join(d, 'pb.yaml'))
      .filter((p) => fs.existsSync(p) && fs.statSync(p).isFile());

    const activeManifests = nearestManifest ? [nearestManifest] : allMemberManifests;

    const protoRoots: string[] = [];
    for (const mf of [...activeManifests, ...allMemberManifests]) {
      for (const r of resolveManifestProtoRoots(mf)) {
        if (!protoRoots.includes(r)) {
          protoRoots.push(r);
        }
      }
    }
    if (!protoRoots.includes(realWorkDir)) {
      protoRoots.push(realWorkDir);
    }

    const activeSearchDirs = nearestManifest
      ? [path.dirname(nearestManifest), ...resolveManifestProtoRoots(nearestManifest)]
      : useDirs.length > 0
        ? useDirs
        : [workRootDir];

    return {
      hasManifest: true,
      resolutionRootDir: workRootDir,
      manifestFiles: activeManifests,
      protoSourceRoots: protoRoots,
      testSearchDirs: dedupeStrings(activeSearchDirs),
    };
  }

  if (nearestManifest) {
    const modRootDir = realpathBestEffort(path.dirname(nearestManifest));
    const protoRoots = resolveManifestProtoRoots(nearestManifest);
    return {
      hasManifest: true,
      resolutionRootDir: modRootDir,
      manifestFiles: [nearestManifest],
      protoSourceRoots: dedupeStrings([...protoRoots, realWorkDir]),
      testSearchDirs: dedupeStrings([modRootDir, ...protoRoots]),
    };
  }

  return {
    hasManifest: false,
    resolutionRootDir: realWorkDir,
    manifestFiles: [],
    protoSourceRoots: [realWorkDir],
    testSearchDirs: [realWorkDir],
  };
}

function isRulesetFileName(name: string): boolean {
  return name.endsWith('.rules.yaml') && name.length > '.rules.yaml'.length;
}

function isRuleTestFixtureName(name: string): boolean {
  return (
    (name.endsWith('_test.proto') && name.length > '_test.proto'.length) ||
    (name.endsWith('.test.yaml') && name.length > '.test.yaml'.length)
  );
}

/**
 * Mirrors `pb`'s `check.RunTests` discovery: a root produces runnable rule tests if and only if
 * walking that root (skipping nested directories that carry their own `pb.yaml` or `pb.work`)
 * finds BOTH at least one `<stem>.rules.yaml` file AND at least one `<stem>_test.proto` or
 * `<stem>.test.yaml` fixture (filtering fixtures to `targetFilterDir` when non-empty).
 */
function rootHasPairedRuleTests(rootDir: string, targetFilterPath?: string): boolean {
  if (!fs.existsSync(rootDir)) {
    return false;
  }
  const realRoot = realpathBestEffort(rootDir);
  const rootStat = fs.statSync(realRoot);
  if (!rootStat.isDirectory()) {
    return false;
  }

  const realFilter = targetFilterPath ? realpathBestEffort(targetFilterPath) : undefined;
  let foundRuleset = false;
  let foundFixture = false;

  const stack = [realRoot];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }

    // Skip nested standalone pb modules/workspaces below rootDir (`skipNestedManifests` in `pb`).
    if (cur !== realRoot) {
      const hasNestedManifest = entries.some(
        (e) => e.isFile() && (e.name === 'pb.yaml' || e.name === 'pb.work'),
      );
      if (hasNestedManifest) {
        continue;
      }
    }

    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIPPED_WALK_DIRS.has(ent.name)) {
          stack.push(path.join(cur, ent.name));
        }
        continue;
      }
      if (!ent.isFile()) {
        continue;
      }
      if (isRulesetFileName(ent.name)) {
        foundRuleset = true;
      }
      if (isRuleTestFixtureName(ent.name)) {
        const fullFile = path.join(cur, ent.name);
        if (!realFilter || isPathWithinOrEqual(fullFile, realFilter)) {
          foundFixture = true;
        }
      }
      if (foundRuleset && foundFixture) {
        return true;
      }
    }
  }

  return foundRuleset && foundFixture;
}

export function hasApplicableRuleTests(
  governed: GovernedProject,
  workingDir: string,
  targets: readonly string[] = [],
): boolean {
  const roots = dedupeStrings(governed.testSearchDirs.map((d) => realpathBestEffort(d)));

  if (targets.length === 0) {
    return roots.some((r) => rootHasPairedRuleTests(r));
  }

  for (const t of targets) {
    for (const base of dedupeStrings([
      realpathBestEffort(workingDir),
      ...governed.protoSourceRoots,
      governed.resolutionRootDir,
    ])) {
      const candidate = path.resolve(base, t);
      if (!fs.existsSync(candidate)) {
        continue;
      }
      const realCand = realpathBestEffort(candidate);
      const st = fs.statSync(realCand);
      if (st.isFile() && !isRuleTestFixtureName(path.basename(realCand))) {
        continue;
      }
      for (const r of roots) {
        if (
          (isPathWithinOrEqual(realCand, r) || isPathWithinOrEqual(r, realCand)) &&
          rootHasPairedRuleTests(r, realCand)
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

export function resolveFmtArguments(
  governed: GovernedProject,
  workingDir: string,
  includeDirs: readonly string[],
  targets: readonly string[],
): string[] {
  if (targets.length === 0) {
    if (includeDirs.length > 0) {
      return [...includeDirs];
    }
    return [];
  }

  const realWorkDir = realpathBestEffort(workingDir);
  const resolvedArgs: string[] = [];

  for (const t of targets) {
    const direct = path.resolve(realWorkDir, t);
    if (fs.existsSync(direct)) {
      resolvedArgs.push(t);
      continue;
    }
    let mapped: string | undefined;
    for (const root of governed.protoSourceRoots) {
      const cand = path.resolve(root, t);
      if (fs.existsSync(cand)) {
        const rel = path.relative(realWorkDir, realpathBestEffort(cand));
        mapped = rel !== '' ? rel : '.';
        break;
      }
    }
    resolvedArgs.push(mapped ?? t);
  }
  return resolvedArgs;
}

export function resolveCheckInvocation(options: ResolveAgainstOptions): ResolvedCheckCommand {
  const raw = options.againstInput.trim();
  const lower = raw.toLowerCase();

  if (lower === 'none') {
    return { subcommand: 'lint' };
  }
  if (lower === 'config') {
    return { subcommand: 'check' };
  }
  if (raw !== '' && lower !== 'auto') {
    return { subcommand: 'check', against: raw };
  }

  const env = options.env ?? process.env;
  const eventName = (env.GITHUB_EVENT_NAME ?? '').trim();
  const rawBaseRef = (env.GITHUB_BASE_REF ?? '').trim();
  const serverUrl = (env.GITHUB_SERVER_URL ?? '').trim().replace(/\/+$/, '');
  const repository = (env.GITHUB_REPOSITORY ?? '').trim();

  if (!PR_EVENTS.has(eventName) || !rawBaseRef || !serverUrl || !repository) {
    return { subcommand: 'check' };
  }

  const governed = discoverGovernedProject(
    options.workingDir,
    options.workspaceDir,
    options.configPath,
    options.includeDirs,
  );

  let anyNeedsAutoAgainst = false;
  let anyHasExplicitAgainst = false;

  for (const mf of governed.manifestFiles) {
    try {
      const content = fs.readFileSync(mf, 'utf8');
      const info = inspectManifest(content);
      if (info.hasBreakingSection) {
        if (info.hasExplicitAgainst) {
          anyHasExplicitAgainst = true;
        } else {
          anyNeedsAutoAgainst = true;
        }
      }
    } catch {
      // Let pb surface manifest read errors directly.
    }
  }

  if (!anyNeedsAutoAgainst || anyHasExplicitAgainst) {
    return { subcommand: 'check' };
  }

  const cleanBaseRef = rawBaseRef.startsWith('refs/') ? rawBaseRef : `refs/heads/${rawBaseRef}`;
  const realRoot = realpathBestEffort(options.workspaceDir);
  const anchorDir = isPathWithinOrEqual(governed.resolutionRootDir, realRoot)
    ? governed.resolutionRootDir
    : realpathBestEffort(options.workingDir);

  const rel = path.relative(realRoot, anchorDir);
  const isCleanSubdir =
    rel !== '' &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel);
  const subdirOpt = isCleanSubdir ? `,subdir=${rel.split(path.sep).join('/')}` : '';

  return {
    subcommand: 'check',
    against: `${serverUrl}/${repository}.git#${cleanBaseRef}${subdirOpt}`,
  };
}

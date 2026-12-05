import * as fs from 'node:fs';
import * as path from 'node:path';

import { AnnotationProperties, error, realpathBestEffort, warning } from './core.js';

export interface PbJsonFinding {
  rule: string;
  severity: string;
  message: string;
  path?: string;
  line?: number;
  column?: number;
  end_line?: number;
  end_column?: number;
  base?: boolean;
}

export interface ParsedCheckDiagnostics {
  findings: PbJsonFinding[];
  errorsCount: number;
  warningsCount: number;
}

export interface UnformattedFileLocation {
  path: string;
  line?: number;
}

export interface StageOutcome {
  stage: string;
  status: 'passed' | 'failed' | 'skipped';
  detail: string;
}

function toWorkspaceRelativePosix(candidateAbs: string, workspaceDir: string): string | undefined {
  const realWorkspace = realpathBestEffort(workspaceDir);
  const realCandidate = realpathBestEffort(candidateAbs);
  const rel = path.relative(realWorkspace, realCandidate);
  if (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  ) {
    return rel.split(path.sep).join('/');
  }
  return undefined;
}

export function normalizeWorkspacePath(
  filePath: string | undefined,
  workingDir: string,
  workspaceDir: string,
  protoSourceRoots: readonly string[] = [],
): string | undefined {
  if (!filePath || filePath.trim() === '') {
    return undefined;
  }
  const raw = filePath.trim();

  // Handle explicit absolute paths (including Windows C:\... paths when running on win32).
  if (path.isAbsolute(raw)) {
    return toWorkspaceRelativePosix(raw, workspaceDir) ?? raw.replace(/\\/g, '/');
  }
  if (/^[A-Za-z]:[\\/]/.test(raw)) {
    const normWin = raw.replace(/\\/g, '/');
    const normWs = (/^[A-Za-z]:[\\/]/.test(workspaceDir)
      ? workspaceDir
      : path.resolve(workspaceDir)
    )
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');
    if (normWin.toLowerCase().startsWith(`${normWs.toLowerCase()}/`)) {
      return normWin.slice(normWs.length + 1);
    }
    return normWin;
  }

  const isProtoPath = raw.toLowerCase().endsWith('.proto');

  // 1. Check existing files across ordered protoSourceRoots (for .proto logical import paths) plus workingDir.
  const searchBases = isProtoPath ? [...protoSourceRoots, workingDir] : [workingDir, ...protoSourceRoots];
  const seenBases = new Set<string>();
  for (const base of searchBases) {
    const realBase = realpathBestEffort(base);
    if (seenBases.has(realBase)) {
      continue;
    }
    seenBases.add(realBase);
    const candidate = path.resolve(realBase, raw);
    if (fs.existsSync(candidate)) {
      const wsRel = toWorkspaceRelativePosix(candidate, workspaceDir);
      if (wsRel) {
        return wsRel;
      }
    }
  }

  if (!isProtoPath) {
    const nonProtoCandidate = path.resolve(workingDir, raw);
    return toWorkspaceRelativePosix(nonProtoCandidate, workspaceDir) ?? raw.replace(/\\/g, '/');
  }

  // 2. For deleted [baseline] .proto files (absent on disk), pick the protoSourceRoot with the deepest
  //    existing directory prefix of `raw` (so multi-member `pb.work` workspaces attribute deleted
  //    files to the owning member), falling back to the primary proto source root or workingDir.
  let bestRoot = protoSourceRoots.length > 0 ? protoSourceRoots[0] : workingDir;
  if (protoSourceRoots.length > 1) {
    const normRaw = raw.replace(/\\/g, '/');
    let bestDepth = -1;
    for (const root of protoSourceRoots) {
      const realRoot = realpathBestEffort(root);
      let prefix = path.posix.dirname(normRaw);
      while (prefix !== '.' && prefix !== '/' && prefix !== '') {
        const candDir = path.resolve(realRoot, prefix);
        try {
          if (fs.statSync(candDir).isDirectory()) {
            const depth = prefix.split('/').length;
            if (depth > bestDepth) {
              bestDepth = depth;
              bestRoot = realRoot;
            }
            break;
          }
        } catch {
          // Directory does not exist under this root; try parent prefix.
        }
        const nextPrefix = path.posix.dirname(prefix);
        if (nextPrefix === prefix) {
          break;
        }
        prefix = nextPrefix;
      }
    }
  }

  const fallbackCandidate = path.resolve(bestRoot, raw);
  return toWorkspaceRelativePosix(fallbackCandidate, workspaceDir) ?? raw.replace(/\\/g, '/');
}

export function parseCheckNdjson(stdout: string): ParsedCheckDiagnostics {
  const findings: PbJsonFinding[] = [];
  let errorsCount = 0;
  let warningsCount = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: PbJsonFinding;
    try {
      parsed = JSON.parse(trimmed) as PbJsonFinding;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed.rule !== 'string' || typeof parsed.message !== 'string') {
      continue;
    }
    findings.push(parsed);
    if (parsed.severity === 'warning') {
      warningsCount++;
    } else {
      errorsCount++;
    }
  }

  return { findings, errorsCount, warningsCount };
}

export function emitFindingAnnotations(
  findings: readonly PbJsonFinding[],
  workingDir: string,
  workspaceDir: string,
  stream: NodeJS.WritableStream = process.stdout,
  protoSourceRoots: readonly string[] = [],
): void {
  for (const f of findings) {
    const file = normalizeWorkspacePath(f.path, workingDir, workspaceDir, protoSourceRoots);
    const props: AnnotationProperties = {
      title: `pb (${f.rule})`,
      file,
      line: f.line,
      col: f.column,
      endLine: f.end_line,
      endColumn: f.end_column,
    };
    const prefix = f.base ? '[baseline] ' : '';
    const msg = `${prefix}${f.message}`;
    if (f.severity === 'warning') {
      warning(msg, props, stream);
    } else {
      error(msg, props, stream);
    }
  }
}

const COMPILER_DIAG_RE =
  /(?:^|:\s+)((?:[A-Za-z]:[\\/])?(?:[^\r\n:]+(?:\.proto|\.yaml)|(?:[^\r\n:]+[\\/])?(?:pb\.work|pb\.lock))):(\d+):(?:(\d+):)?\s*(.+)$/;

export function emitStderrCompilerAnnotations(
  stderr: string,
  workingDir: string,
  workspaceDir: string,
  stream: NodeJS.WritableStream = process.stdout,
  protoSourceRoots: readonly string[] = [],
): number {
  let count = 0;
  for (const rawLine of stderr.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    const withoutPrefix = trimmed.startsWith('pb: ') ? trimmed.slice(4) : trimmed;
    const match = COMPILER_DIAG_RE.exec(withoutPrefix);
    if (!match) {
      continue;
    }
    const file = normalizeWorkspacePath(match[1], workingDir, workspaceDir, protoSourceRoots);
    const line = Number.parseInt(match[2], 10);
    const col = match[3] ? Number.parseInt(match[3], 10) : undefined;
    error(match[4], { title: 'pb', file, line, col }, stream);
    count++;
  }
  return count;
}

const DIFF_OLD_HEADER_RE = /^---\s+(.+)$/;
const DIFF_NEW_HEADER_RE = /^\+\+\+\s+(.+)$/;
const DIFF_HUNK_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

export function parseFmtUnifiedDiff(diffOutput: string): UnformattedFileLocation[] {
  const results: UnformattedFileLocation[] = [];
  const seen = new Set<string>();
  const lines = diffOutput.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const oldMatch = DIFF_OLD_HEADER_RE.exec(lines[i]);
    if (!oldMatch || i + 1 >= lines.length) {
      continue;
    }
    const newMatch = DIFF_NEW_HEADER_RE.exec(lines[i + 1]);
    if (!newMatch) {
      continue;
    }
    // `pb fmt -d` prints exact `--- <path>` / `+++ <path>` headers without Git `a/` or `b/` prefixes.
    const rawPath = newMatch[1].trim();
    let firstLine: number | undefined;
    if (i + 2 < lines.length) {
      const hunkMatch = DIFF_HUNK_RE.exec(lines[i + 2]);
      if (hunkMatch) {
        firstLine = Number.parseInt(hunkMatch[1], 10);
      }
    }
    if (!seen.has(rawPath)) {
      seen.add(rawPath);
      results.push({ path: rawPath, line: firstLine });
    }
    i += 1;
  }

  return results;
}

export function renderStepSummary(
  version: string,
  stages: readonly StageOutcome[],
  errorsCount: number,
  warningsCount: number,
): string {
  const lines: string[] = [
    `### \`pb\` (\`${version}\`)`,
    '',
    '| Stage | Status | Details |',
    '| :--- | :--- | :--- |',
  ];

  for (const s of stages) {
    const badge =
      s.status === 'passed' ? 'Passed' : s.status === 'failed' ? 'Failed' : 'Skipped';
    const detail = s.detail.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    lines.push(`| \`${s.stage}\` | **${badge}** | ${detail} |`);
  }

  if (errorsCount > 0 || warningsCount > 0) {
    lines.push('');
    lines.push(`Findings: **${errorsCount}** error(s), **${warningsCount}** warning(s).`);
  }

  lines.push('');
  return lines.join('\n');
}

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface AnnotationProperties {
  title?: string;
  file?: string;
  line?: number;
  col?: number;
  endLine?: number;
  endColumn?: number;
}

export function escapeCommandData(value: string): string {
  return value
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

export function escapeCommandProperty(value: string): string {
  return value
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/:/g, '%3A')
    .replace(/,/g, '%2C');
}

export function formatWorkflowCommand(
  command: string,
  properties: Record<string, string | number | undefined>,
  message: string,
): string {
  const propEntries: string[] = [];
  for (const [k, v] of Object.entries(properties)) {
    if (v === undefined || v === '') {
      continue;
    }
    propEntries.push(`${k}=${escapeCommandProperty(String(v))}`);
  }
  const propPart = propEntries.length > 0 ? ` ${propEntries.join(',')}` : '';
  return `::${command}${propPart}::${escapeCommandData(message)}`;
}

export function issueCommand(
  command: string,
  properties: Record<string, string | number | undefined>,
  message: string,
  stream: NodeJS.WritableStream = process.stdout,
): void {
  stream.write(`${formatWorkflowCommand(command, properties, message)}${os.EOL}`);
}

export function info(message: string, stream: NodeJS.WritableStream = process.stdout): void {
  stream.write(`${message}${os.EOL}`);
}

export function notice(
  message: string,
  props: AnnotationProperties = {},
  stream: NodeJS.WritableStream = process.stdout,
): void {
  issueCommand('notice', annotationPropsRecord(props), message, stream);
}

export function warning(
  message: string,
  props: AnnotationProperties = {},
  stream: NodeJS.WritableStream = process.stdout,
): void {
  issueCommand('warning', annotationPropsRecord(props), message, stream);
}

export function error(
  message: string,
  props: AnnotationProperties = {},
  stream: NodeJS.WritableStream = process.stdout,
): void {
  issueCommand('error', annotationPropsRecord(props), message, stream);
}

function annotationPropsRecord(
  props: AnnotationProperties,
): Record<string, string | number | undefined> {
  const line = props.line && props.line > 0 ? props.line : undefined;
  const endLine = props.endLine && props.endLine > 0 ? props.endLine : undefined;
  // GitHub Actions Check Runs API forbids startColumn/endColumn when startLine != endLine.
  const isMultiLine = line !== undefined && endLine !== undefined && endLine !== line;

  return {
    title: props.title,
    file: props.file,
    line,
    endLine,
    col: !isMultiLine && props.col && props.col > 0 ? props.col : undefined,
    endColumn: !isMultiLine && props.endColumn && props.endColumn > 0 ? props.endColumn : undefined,
  };
}

export function setSecret(secret: string, stream: NodeJS.WritableStream = process.stdout): void {
  if (!secret) {
    return;
  }
  issueCommand('add-mask', {}, secret, stream);
}

export async function group<T>(
  title: string,
  fn: () => Promise<T>,
  stream: NodeJS.WritableStream = process.stdout,
): Promise<T> {
  issueCommand('group', {}, title, stream);
  try {
    return await fn();
  } finally {
    issueCommand('endgroup', {}, '', stream);
  }
}

export function getInput(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const canonicalKey = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const raw = env[canonicalKey] ?? env[`INPUT_${name.replace(/[- ]/g, '_').toUpperCase()}`] ?? '';
  return raw.trim();
}

export function getBooleanInput(
  name: string,
  defaultValue: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = getInput(name, env).toLowerCase();
  if (raw === '') {
    return defaultValue;
  }
  if (raw === 'true') {
    return true;
  }
  if (raw === 'false') {
    return false;
  }
  throw new Error(`Invalid boolean value "${raw}" for input "${name}" (expected "true" or "false")`);
}

export function getMultilineInput(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const canonicalKey = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const raw = env[canonicalKey] ?? env[`INPUT_${name.replace(/[- ]/g, '_').toUpperCase()}`] ?? '';
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function appendKeyValueFile(filePath: string, key: string, value: string): void {
  if (!key || /[=\r\n]|<</.test(key)) {
    throw new Error(`Invalid GitHub Actions key name: ${JSON.stringify(key)}`);
  }
  let delimiter = `ghadelim_${crypto.randomBytes(16).toString('hex')}`;
  while (value.includes(delimiter)) {
    delimiter = `ghadelim_${crypto.randomBytes(16).toString('hex')}`;
  }
  const payload = `${key}<<${delimiter}${os.EOL}${value}${os.EOL}${delimiter}${os.EOL}`;
  fs.appendFileSync(filePath, payload, { encoding: 'utf8' });
}

export function setOutput(
  name: string,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const filePath = env.GITHUB_OUTPUT;
  if (filePath) {
    appendKeyValueFile(filePath, name, value);
  }
}

export function saveState(
  name: string,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const filePath = env.GITHUB_STATE;
  if (filePath) {
    appendKeyValueFile(filePath, name, value);
  }
}

export function getState(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return env[`STATE_${name}`] ?? '';
}

export function exportVariable(
  name: string,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  env[name] = value;
  const filePath = env.GITHUB_ENV;
  if (filePath) {
    appendKeyValueFile(filePath, name, value);
  }
}

export function addPath(
  inputPath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  const resolved =
    platform === 'win32' && /^[A-Za-z]:[\\/]/.test(inputPath)
      ? path.win32.normalize(inputPath)
      : path.resolve(inputPath);
  const sep = platform === 'win32' ? ';' : ':';
  const pathKey =
    platform === 'win32'
      ? Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path'
      : 'PATH';
  const current = env[pathKey] ?? '';
  env[pathKey] = current ? `${resolved}${sep}${current}` : resolved;

  const githubPathFile = env.GITHUB_PATH;
  if (githubPathFile) {
    fs.appendFileSync(githubPathFile, `${resolved}${os.EOL}`, { encoding: 'utf8' });
  }
}

export function appendStepSummary(
  markdown: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    fs.appendFileSync(summaryPath, markdown, { encoding: 'utf8' });
  }
}

export function resolveEffectiveHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  explicitHomeDir?: string,
): string {
  if (explicitHomeDir && explicitHomeDir.trim() !== '') {
    return explicitHomeDir;
  }
  const fromEnv = (env.HOME ?? env.USERPROFILE ?? '').trim();
  if (fromEnv !== '') {
    return fromEnv;
  }
  return os.homedir();
}

export function realpathBestEffort(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so paths to deleted/missing files still
    // canonicalize symlinked parent directories (such as /var -> /private/var on macOS).
    const tail: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return resolved;
      }
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync.native(cur);
        return path.join(realParent, ...tail);
      } catch {
        // Keep climbing.
      }
    }
  }
}

export function pathEntryExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function isPathWithinOrEqual(childPath: string, parentDir: string): boolean {
  const realChild = realpathBestEffort(childPath);
  const realParent = realpathBestEffort(parentDir);
  const rel = path.relative(realParent, realChild);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

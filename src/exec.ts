import { spawn } from 'node:child_process';

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdoutStream?: NodeJS.WritableStream;
  stderrStream?: NodeJS.WritableStream;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function execCommand(
  command: string,
  args: readonly string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      if (options.stdoutStream) {
        options.stdoutStream.write(chunk);
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
      if (options.stderrStream) {
        options.stderrStream.write(chunk);
      }
    });

    child.on('error', (err) => {
      reject(new Error(`Failed to execute "${command}": ${err.message}`));
    });

    child.on('close', (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === null) {
        resolve({
          exitCode: 128,
          stdout,
          stderr: stderr || `Process "${command}" terminated by signal ${signal ?? 'unknown'}`,
        });
        return;
      }
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

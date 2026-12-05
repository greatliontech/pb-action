import { error } from './core.js';
import { runAction } from './runner.js';

async function main(): Promise<void> {
  try {
    const result = await runAction();
    if (!result.passed) {
      process.exitCode = 1;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    error(msg, { title: 'pb-action' });
    process.exitCode = 1;
  }
}

void main();

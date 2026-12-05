import { notice } from './core.js';
import { savePbCacheFromState } from './cache.js';

async function post(): Promise<void> {
  try {
    await savePbCacheFromState();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    notice(`Post-step PBCACHE save skipped: ${msg}`, { title: 'pb-action cache' });
  }
}

void post();

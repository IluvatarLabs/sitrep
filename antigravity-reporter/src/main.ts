// antigravity-reporter entrypoint: reads local Antigravity CLI and IDE sessions read-only and reports them to SITREP.
import { loadDotEnv, readConfig } from './config.js';
import { AntigravityDaemon } from './daemon.js';

async function main(): Promise<void> {
  loadDotEnv();
  const cfg = readConfig();
  const daemon = new AntigravityDaemon(cfg);
  const stop = () => {
    daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await daemon.start();
}

void main();

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Docker's frontend reads client/src directly and skips this build during install.
// Other dependency lifecycle scripts still run, including native tool setup.
if (process.env.DEX_CLIENT_SKIP_PREPARE !== '1') {
  const npmCli = process.env.npm_execpath;
  const result = spawnSync(
    npmCli ? process.execPath : 'npm',
    npmCli ? [npmCli, 'run', 'build'] : ['run', 'build'],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'inherit' },
  );
  if (result.error) {
    console.error(result.error.message);
  }
  process.exitCode = result.status ?? 1;
}

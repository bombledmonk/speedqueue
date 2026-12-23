/**
 * Downloads a private copy of Firefox for `npm run test:firefox`, so tests never touch the
 * Firefox you use.
 */
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const dir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.cache'), 'speedqueue-test');
const res = spawnSync(
  'npx',
  ['--yes', '@puppeteer/browsers', 'install', 'firefox@stable', '--path', `"${dir}"`],
  { stdio: 'inherit', shell: true },
);
process.exit(res.status ?? 1);

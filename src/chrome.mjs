import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const CANDIDATE_PATHS = {
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  ],
  win32: [
    join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    join(
      process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)',
      'Google\\Chrome\\Application\\chrome.exe',
    ),
    join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
  ],
};

const PATH_NAMES =
  process.platform === 'win32'
    ? ['chrome.exe', 'chromium.exe']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome'];

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Locate a usable Chrome or Chromium binary on the machine. */
export function findChrome(explicitPath) {
  const override = explicitPath || process.env.CHROME_PATH;
  if (override) {
    if (isExecutable(override)) return override;
    throw new Error(`Chrome binary not found or not executable: ${override}`);
  }
  for (const candidate of CANDIDATE_PATHS[process.platform] ?? []) {
    if (isExecutable(candidate)) return candidate;
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    for (const name of PATH_NAMES) {
      const full = join(dir, name);
      if (isExecutable(full)) return full;
    }
  }
  throw new Error(
    'Could not find Chrome or Chromium. Install Chrome/Chromium or pass --chrome / set CHROME_PATH.',
  );
}

/** Launch an isolated headless Chrome instance and return its browser-level CDP WebSocket URL. */
export async function launchChrome({
  chromePath,
  headless = true,
  extraFlags = [],
  timeoutMs = 15_000,
} = {}) {
  const binary = findChrome(chromePath);
  const userDataDir = await mkdtemp(join(tmpdir(), 'why-slow-chrome-'));
  const flags = [
    ...(headless ? ['--headless=new'] : []),
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-sync',
    '--disable-extensions',
    '--disable-dev-shm-usage',
    '--no-sandbox',
    '--mute-audio',
    ...extraFlags,
  ];

  const child = spawn(binary, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';

  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for Chrome DevTools endpoint.\n${stderr.trim()}`));
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      child.stderr.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
    }

    function onData(chunk) {
      stderr += chunk.toString('utf8');
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (match) {
        cleanup();
        resolve(match[1]);
      }
    }

    function onExit(code, signal) {
      cleanup();
      reject(
        new Error(
          `Chrome exited before DevTools became ready (code=${code}, signal=${signal}).\n${stderr.trim()}`,
        ),
      );
    }

    function onError(err) {
      cleanup();
      reject(err);
    }

    child.stderr.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  }).catch(async (err) => {
    child.kill('SIGKILL');
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  });

  async function close() {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((done) => child.once('exit', done));
      child.kill('SIGTERM');
      const force = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, 3000);
      await exited;
      clearTimeout(force);
    }
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }

  return { wsUrl, binary, process: child, close };
}

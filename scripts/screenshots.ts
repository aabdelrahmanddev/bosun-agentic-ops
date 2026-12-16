import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Arguments, main, REPO_ROOT, UsageError } from './lib/common.ts';

/**
 * Saves screenshots of every main screen of the web app in light and dark mode, and of each view of the
 * architecture page at 1920×1080, for `docs/VERIFICATION.md`. It reports every console error and uncaught
 * exception a page raised, and exits non-zero when there was one.
 *
 * It drives a locally installed Chrome over the DevTools protocol with a throwaway profile, so it needs no
 * dependency and never reads the user's browser profile. Start the fixture preview first (`make preview`, which
 * also serves the architecture page at /architecture/), then run `npx tsx scripts/screenshots.ts`.
 *
 * Options: `--base <url>` (default http://127.0.0.1:4173), `--out <dir>` (default docs/verification/screens).
 * Environment: CHROME_PATH when Chrome is not in a usual place.
 */

const APP_SIZE = { width: 1440, height: 900 };
const PROJECTOR_SIZE = { width: 1920, height: 1080 };
/** Time for a screen to fetch its fixtures and finish its entrance motion after the route changed. */
const SETTLE_MS = 1500;
const CALL_TIMEOUT_MS = 30_000;

type Theme = 'light' | 'dark';

/** A screen of the app: a path to open, then optionally a link on it to follow inside the app. */
interface Screen {
  readonly name: string;
  readonly path: string;
  /** CSS selector of a link to click after the path loaded. Fixture ids are made per page load, so dynamic
   * screens are reached by following a link inside the app rather than by URL. */
  readonly follow?: string;
  /** CSS selector of a control to click last, such as a step that opens a drawer (`[role="dialog"]`). */
  readonly open?: string;
}

const SCREENS: readonly Screen[] = [
  { name: '1-connect', path: '/connect' },
  { name: '2-understand', path: '/understand' },
  { name: '3-describe', path: '/describe' },
  {
    name: '3-describe-step',
    path: '/describe',
    follow: 'a[href^="/describe/"]',
    open: 'button[data-step="post-fees"]',
  },
  { name: '4-govern', path: '/govern' },
  { name: '5-run', path: '/run' },
  { name: '5-run-log', path: '/run', follow: 'a[href^="/run/run"]' },
  { name: '5-run-operator-request', path: '/run', follow: 'a[href^="/run/operator/"]' },
  { name: '5-approvals', path: '/approvals' },
  { name: '5-approval', path: '/approvals', follow: 'a[href^="/approvals/"]' },
  // Learn opens on the latest completed run, with a picker for the others.
  { name: '6-learn', path: '/learn' },
];

const ARCHITECTURE_VIEWS = ['overview', 'run', 'governance', 'context', 'security'] as const;

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

interface CdpMessage {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly message: string };
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

/** The few DevTools protocol calls this script needs, over the WebSocket that Node provides. */
class DevTools {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly listeners = new Set<(message: CdpMessage) => void>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as CdpMessage;
      if (message.id !== undefined) {
        const waiter = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) waiter?.reject(new Error(message.error.message));
        else waiter?.resolve(message.result);
        return;
      }
      for (const listener of this.listeners) listener(message);
    });
  }

  static async connect(url: string): Promise<DevTools> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error(`Could not connect to ${url}`)), {
        once: true,
      });
    });
    return new DevTools(socket);
  }

  async send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    const answer = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.socket.send(JSON.stringify({ id, method, params }));
    const timeout = sleep(CALL_TIMEOUT_MS, undefined, { ref: false }).then(() => {
      throw new Error(`${method} did not answer within ${CALL_TIMEOUT_MS / 1000} s`);
    });
    return (await Promise.race([answer, timeout])) as T;
  }

  on(listener: (message: CdpMessage) => void): void {
    this.listeners.add(listener);
  }

  close(): void {
    this.socket.close();
  }
}

function findChrome(): string {
  const candidates = [process.env.CHROME_PATH, ...CHROME_CANDIDATES].filter(
    (path): path is string => path !== undefined && path !== '',
  );
  const found = candidates.find((path) => existsSync(path));
  if (found === undefined) throw new UsageError('Chrome was not found. Set CHROME_PATH to its executable.');
  return found;
}

/** Chrome writes the port it chose into the profile once it listens. */
async function devToolsPort(profile: string): Promise<number> {
  const file = join(profile, 'DevToolsActivePort');
  for (let attempt = 0; attempt < CALL_TIMEOUT_MS / 100; attempt++) {
    if (existsSync(file)) {
      const port = Number.parseInt((await readFile(file, 'utf8')).split('\n')[0] ?? '', 10);
      if (Number.isInteger(port) && port > 0) return port;
    }
    await sleep(100);
  }
  throw new Error(`Chrome did not open its DevTools port within ${CALL_TIMEOUT_MS / 1000} s.`);
}

async function pageSocketUrl(port: number): Promise<string> {
  // The browser can publish its port before the first tab has a debugging endpoint.
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  while (!signal.aborted) {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });
    const targets = (await response.json()) as { type: string; webSocketDebuggerUrl?: string }[];
    const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
    if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    await sleep(100);
  }
  throw new Error('Chrome has no page to drive.');
}

class Camera {
  /** Problems the current screen raised: console errors and uncaught exceptions. */
  private problems: string[] = [];

  constructor(
    private readonly tools: DevTools,
    private readonly out: string,
  ) {
    tools.on((message) => {
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params?.exceptionDetails as {
          text?: string;
          exception?: { description?: string };
        };
        this.problems.push(details.exception?.description ?? details.text ?? 'uncaught exception');
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params?.type === 'error') {
        const args = (message.params.args ?? []) as { value?: unknown; description?: string }[];
        this.problems.push(args.map((arg) => String(arg.value ?? arg.description ?? '')).join(' '));
      }
    });
  }

  async start(): Promise<void> {
    await this.tools.send('Page.enable');
    await this.tools.send('Runtime.enable');
  }

  async look(size: { width: number; height: number }, theme: Theme): Promise<void> {
    await this.tools.send('Emulation.setDeviceMetricsOverride', {
      ...size,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await this.tools.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: theme },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ],
    });
  }

  async open(url: string): Promise<void> {
    this.problems = [];
    await this.tools.send('Page.navigate', { url });
    await this.waitFor('document.readyState === "complete"');
    await sleep(SETTLE_MS);
  }

  /** Follows a link inside the app, so the app keeps the state it built on this page load. */
  async follow(selector: string): Promise<void> {
    await this.waitFor(`document.querySelector(${JSON.stringify(selector)}) !== null`);
    const clicked = await this.evaluate<boolean>(
      `(() => { const link = document.querySelector(${JSON.stringify(selector)}); if (!link) return false; link.click(); return true; })()`,
    );
    if (!clicked) throw new Error(`No link matches ${selector}`);
    await sleep(SETTLE_MS);
  }

  /**
   * Clicks a control that opens a dialog, once the control exists, and waits for the dialog. The page is at the
   * top first: a dialog is fixed to the viewport, so it is captured as a 1440×900 user sees it, not whole-page.
   */
  async openDialog(selector: string): Promise<void> {
    await this.waitFor(`document.querySelector(${JSON.stringify(selector)}) !== null`);
    await this.evaluate('window.scrollTo(0, 0)');
    await this.click(selector);
    await this.waitFor('document.querySelector(\'[role="dialog"]\') !== null');
    await sleep(SETTLE_MS);
  }

  /**
   * Clicks a control as a mouse does: a button takes focus first. Without it, the drawer would remember the main
   * element as the place to return focus to, and React's development double effect would scroll to it.
   */
  async click(selector: string): Promise<void> {
    await this.evaluate(
      `(() => { const control = document.querySelector(${JSON.stringify(selector)}); control?.focus({ preventScroll: true }); control?.click(); })()`,
    );
    await sleep(400);
  }

  /** Capture the whole fixture page so the end of a long run and its cost stay visible. */
  async shoot(name: string, size: { width: number; height: number }, whole: boolean): Promise<string[]> {
    let height = size.height;
    if (whole) {
      const metrics = await this.tools.send<{ cssContentSize: { height: number } }>('Page.getLayoutMetrics');
      height = Math.max(Math.ceil(metrics.cssContentSize.height), size.height);
    }
    const { data } = await this.tools.send<{ data: string }>('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 85,
      clip: { x: 0, y: 0, width: size.width, height, scale: 1 },
      captureBeyondViewport: whole,
    });
    const file = join(this.out, `${name}.jpg`);
    await writeFile(file, Buffer.from(data, 'base64'));
    console.log(
      `  ${relative(REPO_ROOT, file)}${this.problems.length > 0 ? `  (${this.problems.length} problem(s))` : ''}`,
    );
    return [...this.problems];
  }

  private async evaluate<T>(expression: string): Promise<T> {
    const { result } = await this.tools.send<{ result: { value?: T } }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    return result.value as T;
  }

  private async waitFor(condition: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await this.evaluate<boolean>(condition)) return;
      await sleep(100);
    }
    throw new Error(`The page did not reach: ${condition}`);
  }
}

main(async () => {
  const args = new Arguments();
  const base = (args.option('base') ?? 'http://127.0.0.1:4173').replace(/\/$/, '');
  const out = join(REPO_ROOT, args.option('out') ?? 'docs/verification/screens');
  args.done();

  try {
    await fetch(base, { signal: AbortSignal.timeout(3000) });
  } catch {
    throw new UsageError(`Nothing answers at ${base}. Start the fixture preview first: make preview`);
  }
  await mkdir(out, { recursive: true });

  const profile = await mkdtemp(join(tmpdir(), 'bosun-screenshots-'));
  const chrome = spawn(
    findChrome(),
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--hide-scrollbars',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const failures: string[] = [];
  let tools: DevTools | undefined;
  try {
    tools = await DevTools.connect(await pageSocketUrl(await devToolsPort(profile)));
    const camera = new Camera(tools, out);
    await camera.start();

    for (const theme of ['light', 'dark'] as const) {
      console.log(`App, ${theme}:`);
      await camera.look(APP_SIZE, theme);
      for (const screen of SCREENS) {
        await camera.open(`${base}${screen.path}`);
        if (screen.follow !== undefined) await camera.follow(screen.follow);
        if (screen.open !== undefined) await camera.openDialog(screen.open);
        const problems = await camera.shoot(
          `app-${theme}-${screen.name}`,
          APP_SIZE,
          screen.open === undefined,
        );
        failures.push(...problems.map((problem) => `${theme} ${screen.name}: ${problem}`));
      }
    }

    console.log('Architecture page, 1920×1080:');
    await camera.look(PROJECTOR_SIZE, 'light');
    await camera.open(`${base}/architecture/`);
    for (const [index, view] of ARCHITECTURE_VIEWS.entries()) {
      await camera.click(`[aria-controls="view-${view}"]`);
      const problems = await camera.shoot(`architecture-${index + 1}-${view}`, PROJECTOR_SIZE, false);
      failures.push(...problems.map((problem) => `architecture ${view}: ${problem}`));
    }
  } finally {
    tools?.close();
    // Chrome keeps writing its profile until it has exited, so the profile is removed only after that.
    const exited = new Promise<void>((resolve) => chrome.once('exit', () => resolve()));
    chrome.kill();
    await Promise.race([exited, sleep(10_000, undefined, { ref: false })]);
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} problem(s) on the screens:`);
    for (const failure of failures) console.error(`  ${failure}`);
    return 1;
  }
  console.log('\nNo console errors or uncaught exceptions on any screen.');
  return 0;
});

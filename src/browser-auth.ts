/**
 * Browser-based authentication using Playwright.
 *
 * Uses a persistent Chrome profile so you only need to log in once.
 * Subsequent runs extract fresh cookies automatically without manual intervention.
 */

import { chromium } from 'playwright-core';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { DEFAULT_API_KEY, extractSapisid, loadAuth, saveAuth, testAuth, testAuthData } from './auth.js';
import { fetchClientConfig } from './clientconfig.js';

/** Keep in sync with auth.ts — override for containers via a mounted volume. */
const CONFIG_DIR = process.env.GOOGLE_RECORDER_CONFIG_DIR?.trim()
  ? resolve(process.env.GOOGLE_RECORDER_CONFIG_DIR.trim())
  : join(homedir(), '.config', 'google-recorder');
const RECORDER_URL = 'https://recorder.google.com';
const RECORDER_API_HOST = 'pixelrecorder-pa.clients6.google.com';
// Generous window so SSO redirects + 2FA/Duo can be completed at the user's pace.
// Override with GOOGLE_RECORDER_LOGIN_TIMEOUT_MS (0 = wait indefinitely).
const LOGIN_TIMEOUT_MS = (() => {
  const v = process.env.GOOGLE_RECORDER_LOGIN_TIMEOUT_MS?.trim();
  if (v === undefined || v === '') return 600000; // 10 minutes
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 600000;
})();
const BRIDGE_HOME = process.env.CHATGPT_BRIDGE_HOME?.trim()
  ? resolve(process.env.CHATGPT_BRIDGE_HOME)
  : join(homedir(), '.chatgpt-bridge');
const BRIDGE_DAEMON_PATH = join(BRIDGE_HOME, 'daemon.json');

function getProfileDir(): string {
  const shared = process.env.CLI_SHARED_CHROME_USER_DATA_DIR?.trim();
  return shared ? resolve(shared) : join(CONFIG_DIR, 'browser-profile');
}

function getProfileName(): string {
  return process.env.CLI_SHARED_CHROME_PROFILE?.trim() || 'Default';
}

/** Flatpak's exported Chrome launcher, system install then user install. */
const FLATPAK_CHROME_EXPORTS = [
  '/var/lib/flatpak/exports/bin/com.google.Chrome',
  join(homedir(), '.local/share/flatpak/exports/bin/com.google.Chrome'),
];

/** Native Google Chrome binaries Playwright's `channel: 'chrome'` can find. */
const NATIVE_CHROME_PATHS = [
  '/opt/google/chrome/chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
];

/**
 * Pick the browser to drive.
 *
 * `channel: 'chrome'` only knows native installs. On Flatpak-only desktops
 * (Fedora Silverblue, Bazzite, …) the exported launcher is the only Chrome
 * there is, so use it when no native binary exists. Explicit env vars win.
 */
function resolveChromeTarget(): { channel: string } | { executablePath: string } {
  const explicit = process.env.GOOGLE_RECORDER_CHROME_PATH?.trim();
  if (explicit) return { executablePath: explicit };

  const requested = process.env.GOOGLE_RECORDER_CHROME_CHANNEL?.trim();
  if (requested === 'flatpak') {
    const found = FLATPAK_CHROME_EXPORTS.find((path) => existsSync(path));
    return { executablePath: found ?? FLATPAK_CHROME_EXPORTS[0] };
  }
  if (requested) return { channel: requested };

  if (!NATIVE_CHROME_PATHS.some((path) => existsSync(path))) {
    const flatpak = FLATPAK_CHROME_EXPORTS.find((path) => existsSync(path));
    if (flatpak) return { executablePath: flatpak };
  }
  return { channel: 'chrome' };
}

/**
 * Launch options for the dedicated Recorder profile, shared by the interactive
 * login and the silent headless refresh.
 *
 * The profile is deliberately opened with Chrome's portable "basic" password
 * store: a profile encrypted with the desktop's keyring cannot be read on
 * another machine or inside a container (the keyring key stays behind), which
 * is exactly what makes a prepared profile portable into a container.
 * Container-specific flags are opt-in so desktop behaviour is unchanged.
 *
 * Exported so the launch target can be inspected in tests/diagnostics.
 */
export function chromeLaunchOptions(headless: boolean) {
  const args = [
    '--disable-blink-features=AutomationControlled',
    `--profile-directory=${getProfileName()}`,
    '--password-store=basic',
    // /dev/shm is 64 MB by default in Docker; Chrome crashes without this.
    '--disable-dev-shm-usage',
  ];

  if (process.env.GOOGLE_RECORDER_CHROME_NO_SANDBOX === '1') {
    args.push('--no-sandbox');
  }

  const extraArgs = process.env.GOOGLE_RECORDER_CHROME_ARGS?.trim();
  if (extraArgs) {
    args.push(...extraArgs.split(/\s+/));
  }

  return {
    ...resolveChromeTarget(),
    headless,
    args,
    viewport: { width: 1280, height: 800 },
  };
}

type CookieSource = {
  cookies(urls?: string[]): Promise<Array<{ name: string; value: string }>>;
};

type RequestLike = { url(): string; headers(): Record<string, string> };

/**
 * Context shape subset needed to observe requests. Kept structural so both a
 * Playwright BrowserContext and a CDP-connected context work here.
 */
type RequestObservable = {
  on(event: 'request', listener: (request: RequestLike) => void): unknown;
  off?(event: 'request', listener: (request: RequestLike) => void): unknown;
};

/**
 * Collects `X-Goog-Api-Key` values from the Recorder web app's own network
 * traffic. That is how the CLI learns the (rotating) public API key without
 * asking the user to dig through DevTools: the key goes out on every call the
 * web app makes, so we just read it off the wire.
 */
export type ApiKeyCollector = {
  /** Keys seen on Recorder API calls — the ones we actually want. */
  recorderKeys: string[];
  /** Keys seen on other Google API calls (last-resort candidates). */
  otherKeys: string[];
  dispose: () => void;
};

export function attachApiKeyCollector(context: RequestObservable): ApiKeyCollector {
  const recorderKeys: string[] = [];
  const otherKeys: string[] = [];

  const onRequest = (request: RequestLike): void => {
    try {
      const url = request.url();
      const isRecorderApi = url.includes(RECORDER_API_HOST);
      if (!isRecorderApi && !url.includes('clients6.google.com')) return;

      const key = request.headers()['x-goog-api-key'];
      if (!key) return;

      const bucket = isRecorderApi ? recorderKeys : otherKeys;
      if (!bucket.includes(key)) bucket.push(key);
    } catch {
      // Request already finished / headers unavailable — nothing to do.
    }
  };

  context.on('request', onRequest);

  return {
    recorderKeys,
    otherKeys,
    dispose: () => {
      try {
        context.off?.('request', onRequest);
      } catch {
        // Context already closed.
      }
    },
  };
}

/**
 * Pick the API key that actually authorizes the Recorder API.
 *
 * Order: keys observed on Recorder API traffic → keys from other Google APIs →
 * the previously saved key → the built-in public web key. Each candidate is
 * validated with a real GetRecordingList call so we never persist a blocked key
 * (for example the key that belongs to a *different* Google API).
 */
async function resolveApiKey(
  collector: ApiKeyCollector | null,
  credentials: { sapisid: string; cookies: string; authUser: number }
): Promise<{ apiKey: string; validated: boolean; email?: string }> {
  const candidates: string[] = [];
  const add = (key: string | null | undefined): void => {
    if (key && !candidates.includes(key)) candidates.push(key);
  };

  // The app's own config endpoint is the authoritative source for the current
  // key (it also rotates), so try it before anything we observed or guessed.
  const config = await fetchClientConfig(credentials.cookies);
  add(config?.apiKey);

  for (const key of collector?.recorderKeys ?? []) add(key);
  for (const key of collector?.otherKeys ?? []) add(key);
  add(loadAuth()?.apiKey);
  add(DEFAULT_API_KEY);

  for (const apiKey of candidates) {
    if (await testAuthData({ ...credentials, apiKey })) {
      return { apiKey, validated: true, email: config?.email };
    }
  }

  // Nothing validated (expired session, offline, …): keep the best guess so the
  // next run can still work once the session is fresh.
  return { apiKey: candidates[0] ?? DEFAULT_API_KEY, validated: false, email: config?.email };
}

function readBridgeDaemonState(): { port: number; profileDir: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(BRIDGE_DAEMON_PATH, 'utf8')) as Partial<{
      port: number;
      profileDir: string;
    }>;
    if (typeof parsed.port !== 'number' || typeof parsed.profileDir !== 'string') {
      return null;
    }
    return { port: parsed.port, profileDir: resolve(parsed.profileDir) };
  } catch {
    return null;
  }
}

/**
 * Extract cookies from a Playwright browser context and save them, together with
 * the API key observed in the same browsing session.
 */
async function extractAndSaveCookies(
  context: CookieSource,
  authUser: number,
  quiet = false,
  collector: ApiKeyCollector | null = null
): Promise<boolean> {
  // Get cookies from all relevant Google domains
  const cookies = await context.cookies([
    'https://recorder.google.com',
    'https://pixelrecorder-pa.clients6.google.com',
    'https://usercontent.recorder.google.com',
    'https://google.com',
    'https://accounts.google.com',
  ]);

  if (cookies.length === 0) {
    if (!quiet) console.log('No cookies found. Login may not have completed.');
    return false;
  }

  // Build cookie string (deduplicate by name)
  const seen = new Set<string>();
  const cookieParts: string[] = [];
  for (const cookie of cookies) {
    if (!seen.has(cookie.name)) {
      seen.add(cookie.name);
      cookieParts.push(`${cookie.name}=${cookie.value}`);
    }
  }
  const cookieString = cookieParts.join('; ');

  // Check for SAPISID (required for gRPC API auth)
  const sapisid = extractSapisid(cookieString);
  if (!sapisid) {
    if (!quiet) console.log('SAPISID cookie not found. Login may not have completed.');
    return false;
  }

  // Capture the API key too — without it every API call fails with 403.
  const { apiKey, validated, email } = await resolveApiKey(collector, {
    sapisid,
    cookies: cookieString,
    authUser,
  });

  if (email && !quiet) {
    console.log(`Signed in as ${email}.`);
  }

  if (!quiet) {
    if (validated) {
      console.log(`API key captured (${apiKey.slice(0, 8)}...${apiKey.slice(-4)}) and verified.`);
    } else {
      console.log('Could not verify the API key yet (the session may still be settling).');
    }
  }

  saveAuth(cookieString, authUser, apiKey);
  return true;
}

async function refreshCookiesFromBridgeDaemon(authUser: number): Promise<boolean> {
  const bridge = readBridgeDaemonState();
  if (!bridge) return false;

  const profileDir = resolve(getProfileDir());
  if (bridge.profileDir !== profileDir) return false;

  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${bridge.port}`);
    const context = browser.contexts()[0];
    if (!context) return false;
    const collector = attachApiKeyCollector(context);
    try {
      // Only touch a tab that is *already* on Recorder (the daemon may be driving
      // other pages); reloading it makes the app re-issue API calls, which is how
      // the collector sees the current X-Goog-Api-Key.
      const page = context.pages().find((p) => {
        try {
          return p.url().includes('recorder.google.com');
        } catch {
          return false;
        }
      });
      if (page) {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        await page.waitForTimeout(3000).catch(() => {});
      }
      return await extractAndSaveCookies(context, authUser, true, collector);
    } finally {
      collector.dispose();
    }
  } catch {
    return false;
  }
}

/**
 * Open Chrome with a persistent profile, log in if needed, and extract cookies.
 */
export async function browserAuth(authUser: number): Promise<void> {
  // The interactive login needs a real browser window. Give a useful error in
  // headless environments instead of Playwright's "Missing X server" message.
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    console.error('No X display found — the one-time login needs a browser window.');
    console.error('Options:');
    console.error('  - run inside `xvfb-run -a` and drive it over VNC, or');
    console.error('  - forward a display: docker run -e DISPLAY -v /tmp/.X11-unix:/tmp/.X11-unix ...');
    console.error('  - paste cookies instead: `google-recorder auth --manual`');
    process.exit(1);
  }

  const profileDir = getProfileDir();
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }

  console.log('Opening a Chrome window for a one-time Google login.');
  console.log('After this, the CLI refreshes itself silently — no password prompts.\n');

  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>>;
  try {
    context = await chromium.launchPersistentContext(
      profileDir,
      chromeLaunchOptions(false)
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('channel') || msg.includes('chrome') || msg.includes('executable')) {
      console.error('Could not find Chrome. Make sure Google Chrome is installed.');
      console.error('Install from https://www.google.com/chrome/ and re-run `google-recorder auth`.');
      process.exit(1);
    }
    throw error;
  }

  // Watch the page's own API traffic so we can capture the X-Goog-Api-Key
  // (required by every Recorder call) without any manual DevTools work.
  const keyCollector = attachApiKeyCollector(context);

  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(RECORDER_URL, { waitUntil: 'domcontentloaded' });

    // Wait for page to settle
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

    const currentUrl = page.url();

    // Check if we need to log in:
    // - Google login/accounts page
    // - recorder.google.com/about (landing page for non-logged-in users)
    // - No cookies at all
    const needsLogin =
      currentUrl.includes('accounts.google.com') ||
      currentUrl.includes('signin') ||
      currentUrl.includes('/about') ||
      (await context.cookies()).length === 0;

    if (needsLogin) {
      const minutes = LOGIN_TIMEOUT_MS === 0 ? 0 : Math.round(LOGIN_TIMEOUT_MS / 60000);
      console.log('Not logged in. Please sign in to Google in the browser window.');
      console.log(
        minutes === 0
          ? 'Take your time — waiting until you finish. Complete any SSO / 2FA steps.\n'
          : `Take your time (up to ${minutes} minutes) — complete any SSO / 2FA steps.\n`
      );

      // If we're on the /about page, the user needs to click "Go to Recorder"
      // which will redirect to Google sign-in
      if (currentUrl.includes('/about')) {
        console.log('Tip: Click the "Go to Recorder" button on the page to start sign-in.');
      }

      // Poll for the signed-in state by looking for the SAPISID cookie while on
      // the Recorder app. This is robust to the unpredictable SSO redirect chain
      // (IdP -> accounts.google.com -> recorder) and to the page navigating.
      const deadline = LOGIN_TIMEOUT_MS === 0 ? Infinity : Date.now() + LOGIN_TIMEOUT_MS;
      let loggedIn = false;
      while (Date.now() < deadline) {
        let hasSapisid = false;
        try {
          const cks = await context.cookies(['https://recorder.google.com', 'https://www.google.com']);
          hasSapisid = cks.some((c) => c.name === 'SAPISID' && !!c.value);
        } catch {
          // The window/context was closed before sign-in completed.
          console.error(
            '\nThe sign-in window closed before login finished.\n' +
            'Run `google-recorder auth` again and keep the window open until your recordings appear.'
          );
          process.exit(1);
        }

        let url = '';
        try { url = page.url(); } catch { /* between navigations */ }

        if (hasSapisid && url.includes('recorder.google.com') && !url.includes('/about')) {
          loggedIn = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }

      if (!loggedIn) {
        console.error(
          '\nTimed out waiting for sign-in. No problem — just run `google-recorder auth` again.\n' +
          'For an unlimited window, set GOOGLE_RECORDER_LOGIN_TIMEOUT_MS=0.'
        );
        await context.close();
        process.exit(1);
      }

      console.log('Login detected. Finishing up...');
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    } else {
      console.log('Already logged in to Google Recorder.');
    }

    // Small delay to ensure all cookies are set *and* the app has fired its
    // Recorder API calls, so the API key collector has something to read.
    await page.waitForTimeout(2000);

    // Extract and save cookies (+ API key)
    console.log('Extracting cookies and API key...');
    const saved = await extractAndSaveCookies(context, authUser, false, keyCollector);

    if (!saved) {
      console.error('\nFailed to extract cookies. Please try again.');
      await context.close();
      process.exit(1);
    }

    console.log('Credentials saved.\n');

    // Test the saved cookies
    console.log('Testing authentication...');
    const valid = await testAuth();
    if (valid) {
      console.log('Authentication successful!');
    } else {
      console.log('Warning: Authentication test failed.');
      console.log('The cookies were saved but may not be fully valid yet.');
      console.log('Try running `google-recorder auth --check` in a moment.');
    }
  } finally {
    keyCollector.dispose();
    await context.close();
  }
}

/**
 * Headless cookie refresh — no user interaction needed.
 * Uses the existing browser profile to grab fresh cookies.
 * Returns true if successful, false if login is needed.
 */
export async function refreshCookies(authUser: number): Promise<boolean> {
  const bridged = await refreshCookiesFromBridgeDaemon(authUser);
  if (bridged) {
    return true;
  }

  const profileDir = getProfileDir();
  if (!existsSync(profileDir)) {
    return false;
  }

  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>>;
  try {
    context = await chromium.launchPersistentContext(
      profileDir,
      chromeLaunchOptions(true)
    );
  } catch {
    return false;
  }

  const keyCollector = attachApiKeyCollector(context);

  try {
    const page = context.pages()[0] || await context.newPage();
    try {
      await page.goto(RECORDER_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } catch { /* navigation may be interrupted by SSO redirects */ }

    // Allow a *silent* SSO redirect chain to complete: when the Google session
    // has expired but this profile's UH IdP session + remembered Duo device are
    // still valid, navigating to Recorder re-establishes the Google session with
    // no human interaction. We poll for the signed-in state and grab cookies as
    // soon as it appears. Returns fast in the common case (just-expired cookies);
    // waits longer only while a silent re-auth is actually in progress.
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      let hasSapisid = false;
      try {
        const cks = await context.cookies(['https://recorder.google.com', 'https://www.google.com']);
        hasSapisid = cks.some((c) => c.name === 'SAPISID' && !!c.value);
      } catch {
        return false;
      }
      let url = '';
      try { url = page.url(); } catch { /* between navigations */ }
      if (hasSapisid && url.includes('recorder.google.com') && !url.includes('/about')) {
        // Signed in. Give the app a moment to issue its Recorder API calls so the
        // API key collector can pick the key off the wire (it is needed for every
        // request; without it Google answers 403 "unregistered callers").
        const keyDeadline = Date.now() + 8000;
        while (Date.now() < keyDeadline && keyCollector.recorderKeys.length === 0) {
          await new Promise((r) => setTimeout(r, 500));
        }
        return await extractAndSaveCookies(context, authUser, true, keyCollector);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    // Still not signed in after the silent attempt — a fresh interactive login is needed.
    return false;
  } catch {
    return false;
  } finally {
    keyCollector.dispose();
    await context.close();
  }
}

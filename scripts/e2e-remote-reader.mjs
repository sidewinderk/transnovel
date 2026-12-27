#!/usr/bin/env node
// End-to-end check of the remote reader and the next-chapter prefetch.
//
// Runs the built debug app against a throwaway HOME (its own database and config.yaml),
// a local stand-in for the LLM provider, and real chapter pages from the source site.
// The user's own app data is never opened. Requires a connected Tailscale and
//   pnpm build && (cd src-tauri && cargo build)
//
// Not covered: the Stop button of the desktop app, which also ends the translations that
// the remote reader requested. This check does not drive the app window.
//
// Usage: node scripts/e2e-remote-reader.mjs [first-chapter-url]
// Writes .reports/remote-reader-e2e.json and exits non-zero when a check fails.
// When Google Chrome is installed, the reader page is also driven in headless Chrome at a
// phone-sized viewport, and screenshots are saved next to the report.
//
// Limits: the chapters of the work must have more than 20 paragraphs, because the checks
// on parts and on reading during a translation need a second part. Taps are sent as
// mouse events, so the delivery of touch taps in Safari on iOS is not covered.

import { execFile, spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binary = path.join(repoRoot, 'src-tauri', 'target', 'debug', 'TransNovel');
const reportDir = path.join(repoRoot, '.reports');
const reportPath = path.join(reportDir, 'remote-reader-e2e.json');
const appLogPath = path.join(reportDir, 'remote-reader-e2e-app.log');
const firstChapterUrl = process.argv[2] ?? 'https://ncode.syosetu.com/n2267be/1/';
const APP_IDENTIFIER = 'com.azyu.noveltr';
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PROVIDER_DELAY_MS = 1500;
const TRANSLATION_MARK = 'KO:';
// Stands for a credential inside a provider error. It must never reach another device.
const PROVIDER_ERROR_SECRET = 'AIzaSyE2E-not-a-real-key-0123456789';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (description, probe, timeoutMs = 30_000, intervalMs = 250) => {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
};

const detectTailscaleAddress = () =>
  new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.connect(53, '100.100.100.100', () => {
      const { address } = socket.address();
      socket.close();
      const [first, second] = address.split('.').map(Number);
      if (first === 100 && second >= 64 && second <= 127) resolve(address);
      else reject(new Error(`No Tailscale address on this machine (route uses ${address}).`));
    });
  });

const findFreePort = (host) =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, host, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

// Stand-in for an OpenAI-compatible provider. It answers every paragraph of the request
// with the marked original, after a delay long enough for requests to overlap. While
// `state.failing` is set it answers with an error that carries a credential-like value,
// once it has answered `state.answersBeforeFailing` more requests.
const startProvider = async () => {
  const calls = [];
  const state = { failing: false, failures: 0, answersBeforeFailing: 0, delayMs: PROVIDER_DELAY_MS };
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', async () => {
      if (state.failing && state.answersBeforeFailing > 0) {
        state.answersBeforeFailing -= 1;
      } else if (state.failing) {
        state.failures += 1;
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          error: { message: `upstream failed for https://provider.internal/v1?key=${PROVIDER_ERROR_SECRET}` },
        }));
        return;
      }
      const prompt = JSON.parse(body).messages.at(-1).content;
      const paragraphs = new Map();
      for (const match of prompt.matchAll(/<p id="(title|subtitle|p-\d+)">([\s\S]*?)<\/p>/g)) {
        paragraphs.set(match[1], match[2]);
      }
      calls.push({ at: Date.now(), ids: [...paragraphs.keys()] });
      await sleep(state.delayMs);
      const content = [...paragraphs]
        .map(([id, text]) => `<p id="${id}">${TRANSLATION_MARK}${text}</p>`)
        .join('\n');
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: `<main>\n${content}\n</main>` } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { calls, state, port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
};

const request = (host, port, { method = 'GET', pathname, body, headers = {}, timeoutMs = 120_000 }) =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const outgoing = http.request(
      {
        host,
        port,
        method,
        path: pathname,
        timeout: timeoutMs,
        headers: {
          ...(payload === undefined
            ? {}
            : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          text += chunk;
        });
        response.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: response.statusCode, headers: response.headers, text, json });
        });
      },
    );
    outgoing.once('timeout', () => outgoing.destroy(new Error(`${method} ${pathname} timed out`)));
    outgoing.once('error', reject);
    outgoing.end(payload);
  });

const main = async () => {
  if (!fs.existsSync(binary)) {
    throw new Error(`Build the app first: ${binary} does not exist.`);
  }
  fs.mkdirSync(reportDir, { recursive: true });

  const tailscaleAddress = await detectTailscaleAddress();
  const readerPort = await findFreePort(tailscaleAddress);
  const provider = await startProvider();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'transnovel-e2e-'));
  const databasePath = path.join(home, 'Library', 'Application Support', APP_IDENTIFIER, 'novels.db');
  const configDir = path.join(home, '.config', 'transnovel');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.yaml'), [
    'active_model: e2e-model',
    'providers:',
    '  e2e-provider:',
    '    type: openai-compatible',
    '    api_key: e2e-not-a-real-key',
    `    base_url: http://127.0.0.1:${provider.port}/v1`,
    'models:',
    '  e2e-model:',
    '    provider: e2e-provider',
    '    model_id: e2e-model',
    '',
  ].join('\n'));

  const appLog = fs.createWriteStream(appLogPath);
  let app = null;
  const launchApp = () => {
    app = spawn(binary, [], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    app.stdout.pipe(appLog, { end: false });
    app.stderr.pipe(appLog, { end: false });
  };
  const stopApp = async () => {
    const child = app;
    app = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const forceKill = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(forceKill);
  };
  const sql = async (statement) =>
    (await execFileAsync('sqlite3', ['-cmd', '.timeout 5000', databasePath, statement])).stdout.trim();
  const setSettings = async (settings) => {
    for (const [key, value] of Object.entries(settings)) {
      if (!/^[a-z_]+$/.test(key) || !/^[a-z0-9]+$/.test(value)) throw new Error(`Unsafe setting ${key}`);
      await sql(
        `INSERT INTO settings (key, value) VALUES ('${key}', '${value}')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
      );
    }
  };
  const reader = (options) => request(tailscaleAddress, readerPort, options);
  const waitForReader = () =>
    waitFor('the remote reader to listen', async () => (await reader({ pathname: '/', timeoutMs: 2000 })).status === 200);

  // Drives headless Chrome over the DevTools protocol with a throwaway profile and a
  // phone-sized viewport. Plain --window-size cannot go below Chrome's minimum window width.
  const openPhoneBrowser = async () => {
    const chrome = spawn(CHROME, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--hide-scrollbars',
      '--remote-debugging-port=0',
      `--user-data-dir=${path.join(home, 'chrome-profile')}`,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    const endpoint = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error('Chrome did not report a DevTools endpoint')), 20_000);
      chrome.stderr.on('data', (chunk) => {
        stderr += chunk;
        const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      chrome.once('exit', () => reject(new Error('Chrome exited before it was ready')));
    });
    const socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let nextId = 0;
    const pending = new Map();
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    const send = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    await page('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await page('Runtime.evaluate', { expression, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    return {
      evaluate,
      open: (hash) => page('Page.navigate', { url: `http://${tailscaleAddress}:${readerPort}/${hash}` }),
      until: (description, expression) => waitFor(description, () => evaluate(expression), 30_000, 200),
      // A tap at a place given as fractions of the viewport. It goes through the
      // browser's own hit testing, as a finger does.
      tap: async (xFraction, yFraction = 0.5) => {
        const point = { x: Math.round(390 * xFraction), y: Math.round(844 * yFraction), button: 'left', clickCount: 1 };
        await page('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
        await page('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
      },
      screenshot: async (name) => {
        const { data } = await page('Page.captureScreenshot', { format: 'png' });
        const file = path.join(reportDir, `remote-reader-${name}.png`);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        return path.relative(repoRoot, file);
      },
      close: async () => {
        socket.close();
        const exited = new Promise((resolve) => chrome.once('exit', resolve));
        chrome.kill('SIGTERM');
        await exited;
      },
    };
  };
  // True when the page is wider than the phone viewport and would scroll sideways.
  const OVERFLOWS = 'document.documentElement.scrollWidth > window.innerWidth';

  const checks = [];
  const check = (name, passed, detail) => {
    checks.push({ name, passed: Boolean(passed), detail });
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
  };
  const chapterIsTranslated = (chapter) =>
    chapter.paragraphs.length > 0 &&
    chapter.paragraphs.every((paragraph) => paragraph.translated === `${TRANSLATION_MARK}${paragraph.original}`) &&
    chapter.translatedTitle === `${TRANSLATION_MARK}${chapter.title}`;

  try {
    // Phase 1: first launch creates the schema; the reader is off by default.
    launchApp();
    let tableCount = '';
    await waitFor('the app to create its database', async () => {
      if (!fs.existsSync(databasePath)) return false;
      const count = await sql("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table';");
      const stable = count === tableCount && Number(count) > 0;
      tableCount = count;
      return stable;
    }, 60_000, 1500);
    const offByDefault = await reader({ pathname: '/', timeoutMs: 1500 }).then(() => false, () => true);
    check('reader is off until the user enables it', offByDefault);
    await stopApp();

    // Phase 2: reader and prefetch enabled.
    await setSettings({
      remote_reader_enabled: 'true',
      remote_reader_port: String(readerPort),
      prefetch_next_chapter_enabled: 'true',
    });
    launchApp();
    await waitForReader();

    const page = await reader({ pathname: '/' });
    check('reader page is served on the Tailscale address', page.status === 200 && page.text.includes('/reader.js'), {
      address: `http://${tailscaleAddress}:${readerPort}`,
    });
    check(
      'page policy forbids inline and foreign content',
      String(page.headers['content-security-policy']).includes("default-src 'none'"),
    );
    const loopback = await request('127.0.0.1', readerPort, { pathname: '/', timeoutMs: 1500 }).then(
      (response) => `answered ${response.status}`,
      (error) => error.code ?? error.message,
    );
    check('reader does not listen on loopback', loopback === 'ECONNREFUSED', loopback);
    const foreignHost = await reader({ pathname: '/api/library', headers: { Host: 'evil.example.com' } });
    check('a foreign Host header is refused', foreignHost.status === 403, foreignHost.status);
    const foreignUrl = await reader({
      method: 'POST',
      pathname: '/api/chapter',
      body: { url: `http://127.0.0.1:${provider.port}/?next=${firstChapterUrl}` },
    });
    check('a URL outside the supported sites is refused without a fetch', foreignUrl.status === 400, foreignUrl.status);
    const mixedHostUrl = await reader({
      method: 'POST',
      pathname: '/api/chapter',
      body: { url: `https://kakuyomu.jp/?x=${firstChapterUrl}` },
    });
    check(
      'a supported host that carries another site\'s URL is refused',
      mixedHostUrl.status === 400 && mixedHostUrl.json?.code === 'unsupported_url',
      { status: mixedHostUrl.status, code: mixedHostUrl.json?.code },
    );

    const emptyLibrary = await reader({ pathname: '/api/library' });
    check('library starts empty', emptyLibrary.status === 200 && emptyLibrary.json.length === 0);

    // An untranslated chapter is translated on demand.
    const first = await reader({ method: 'POST', pathname: '/api/chapter', body: { url: firstChapterUrl } });
    check('opening an untranslated chapter translates it', first.status === 200 && chapterIsTranslated(first.json), {
      status: first.status,
      error: first.json?.error,
      paragraphs: first.json?.paragraphs?.length,
      title: first.json?.translatedTitle,
    });
    if (first.status !== 200) throw new Error(`Cannot continue: ${first.text}`);
    // A chapter that is shown goes to the provider in parts, so that progress can be
    // reported. A part must carry the IDs it would have in one whole-chapter request:
    // a part that started again at `title` would be translated as a new chapter.
    const firstParts = provider.calls.map((call) => call.ids);
    const firstIds = firstParts.flat();
    const bodyNumbers = firstIds.filter((id) => id.startsWith('p-')).map((id) => Number(id.slice(2)));
    check(
      'a shown chapter goes to the provider in parts whose paragraph IDs continue',
      firstParts.length >= 2 &&
        firstParts.every((ids) => ids.length <= 20) &&
        firstIds[0] === 'title' &&
        new Set(firstIds).size === firstIds.length &&
        bodyNumbers.every((number, index) => index === 0 || number > bodyNumbers[index - 1]),
      { parts: firstParts.map((ids) => `${ids[0]}..${ids.at(-1)} (${ids.length})`) },
    );
    // A path that names one work and resolves to another must be stored under the work
    // that is fetched. This chapter is already translated, so the request costs nothing.
    const [, workId] = new URL(firstChapterUrl).pathname.split('/');
    const dotDot = await reader({
      method: 'POST',
      pathname: '/api/chapter',
      body: { url: firstChapterUrl.replace(`/${workId}/`, `/n0000zz/9/../../${workId}/`) },
    });
    check(
      'a path with ".." is resolved before the work is identified',
      dotDot.status === 200 && dotDot.json.novelId === workId && dotDot.json.url === firstChapterUrl,
      { status: dotDot.status, novelId: dotDot.json?.novelId, url: dotDot.json?.url },
    );
    const secondUrl = first.json.nextUrl;
    check('chapter reports its next chapter', typeof secondUrl === 'string' && secondUrl.length > 0, secondUrl);

    // Opening a chapter while its prefetch is running must not pay for it twice.
    const callsBeforeSecond = provider.calls.length;
    const prefetchSecond = await reader({ method: 'POST', pathname: '/api/prefetch', body: { url: secondUrl } });
    check('prefetch is accepted when the setting is on', prefetchSecond.status === 202 && prefetchSecond.json.started === true, prefetchSecond.json);
    await waitFor('the prefetch to reach the provider', () => provider.calls.length > callsBeforeSecond, 20_000, 50);
    const repeatedPrefetch = await reader({ method: 'POST', pathname: '/api/prefetch', body: { url: secondUrl } });
    check(
      'a repeated prefetch of a chapter in flight is not queued again',
      repeatedPrefetch.status === 200 && repeatedPrefetch.json.started === false,
      repeatedPrefetch.json,
    );
    const second = await reader({ method: 'POST', pathname: '/api/chapter', body: { url: secondUrl } });
    const secondIds = provider.calls.slice(callsBeforeSecond).flatMap((call) => call.ids);
    check(
      'opening a chapter during its prefetch waits for it instead of translating twice',
      second.status === 200 && chapterIsTranslated(second.json) && new Set(secondIds).size === secondIds.length,
      { providerCalls: provider.calls.length - callsBeforeSecond, requestedIds: secondIds.length },
    );

    // A finished prefetch makes the next chapter open from the cache.
    const thirdUrl = second.json.nextUrl;
    const { site, novelId } = second.json;
    const chaptersPath = `/api/novels/${encodeURIComponent(site)}/${encodeURIComponent(novelId)}/chapters`;
    await reader({ method: 'POST', pathname: '/api/prefetch', body: { url: thirdUrl } });
    await waitFor('the third chapter to be prefetched', async () => {
      const list = await reader({ pathname: chaptersPath });
      return list.json.some((chapter) => chapter.number === second.json.chapterNumber + 1 && chapter.translated);
    }, 60_000, 500);
    const callsBeforeThird = provider.calls.length;
    const startedAt = Date.now();
    const third = await reader({ method: 'POST', pathname: '/api/chapter', body: { url: thirdUrl } });
    check(
      'a prefetched chapter opens without a provider request',
      third.status === 200 && chapterIsTranslated(third.json) && provider.calls.length === callsBeforeThird,
      { providerCalls: provider.calls.length - callsBeforeThird, openMs: Date.now() - startedAt },
    );

    const callsBeforeTitles = provider.calls.length;
    const library = await reader({ pathname: '/api/library' });
    const sameWork = (entry) => entry.site === site && entry.novelId === novelId;
    const novel = library.json.find(sameWork);
    check('library lists the work with its translated chapters', novel?.translatedChapterCount === 3, novel);
    // Reading the library spends nothing. Titles are translated only on a request that
    // a page of another site cannot make: a form cannot send a JSON content type.
    const askForTitles = (headers) =>
      reader({ method: 'POST', pathname: '/api/library/titles', ...(headers ? { headers } : { body: {} }) });
    const formRequest = await askForTitles({ 'Content-Type': 'application/x-www-form-urlencoded' });
    await sleep(PROVIDER_DELAY_MS + 500);
    check(
      'reading the library and a title request without a JSON body start no provider request',
      novel?.translatedTitle === null && formRequest.status === 415 && provider.calls.length === callsBeforeTitles,
      { title: novel?.translatedTitle, formRequest: formRequest.status, providerCalls: provider.calls.length - callsBeforeTitles },
    );
    // A provider error costs one request for the one missing title and leaves the
    // source title.
    const failuresBeforeTitles = provider.state.failures;
    provider.state.failing = true;
    const failedTitles = await askForTitles();
    await waitFor('the title request to reach the provider', () => provider.state.failures > failuresBeforeTitles, 20_000, 100)
      .catch(() => null);
    await sleep(1000);
    provider.state.failing = false;
    const afterFailure = (await reader({ pathname: '/api/library' })).json.find(sameWork);
    check(
      'a failed title translation costs one provider request and leaves the source title',
      failedTitles.status === 200 &&
        failedTitles.json.missing === 1 &&
        provider.state.failures === failuresBeforeTitles + 1 &&
        afterFailure?.translatedTitle === null,
      { answer: failedTitles.json, providerFailures: provider.state.failures - failuresBeforeTitles },
    );
    const chapterList = await reader({ pathname: chaptersPath });
    check(
      'chapter list marks the three chapters as translated',
      chapterList.json.filter((chapter) => chapter.translated).length === 3,
      chapterList.json.map((chapter) => ({ number: chapter.number, translated: chapter.translated })),
    );

    // A provider failure must reach the other device as fixed text only, and must not
    // leave the chapter claimed.
    // The provider answers the first part of the chapter and fails at the second.
    const fourthUrl = third.json.nextUrl;
    const failuresBeforeFourth = provider.state.failures;
    const callsBeforeFourth = provider.calls.length;
    provider.state.answersBeforeFailing = 1;
    provider.state.failing = true;
    const providerFailure = await reader({ method: 'POST', pathname: '/api/chapter', body: { url: fourthUrl } });
    provider.state.failing = false;
    const answeredPart = provider.calls.slice(callsBeforeFourth).flatMap((call) => call.ids);
    check(
      'a provider failure is answered with a code and no internal detail',
      providerFailure.status === 502 &&
        providerFailure.json?.code === 'translation_failed' &&
        provider.state.failures > failuresBeforeFourth &&
        !providerFailure.text.includes(PROVIDER_ERROR_SECRET) &&
        !providerFailure.text.includes('provider.internal') &&
        !providerFailure.text.includes('127.0.0.1'),
      { status: providerFailure.status, body: providerFailure.json, providerFailures: provider.state.failures - failuresBeforeFourth },
    );
    // While the retry runs, the progress route must report the part that is translated,
    // and nothing after it: a page that reads along must never show a paragraph twice
    // or out of place.
    const askProgress = (body) => reader({ method: 'POST', pathname: '/api/chapter/progress', body });
    const callsBeforeRetry = provider.calls.length;
    const retrying = reader({ method: 'POST', pathname: '/api/chapter', body: { url: fourthUrl } });
    const partial = await waitFor('a partly translated chapter', async () => {
      const { json } = await askProgress({ url: fourthUrl, have: 0 });
      return json?.state === 'translating' && json.translated > 0 && json.translated < json.total ? json : null;
    }, 30_000, 100).catch(() => null);
    const countsOnly = await askProgress({ url: fourthUrl });
    const partialBody = partial ? partial.translated - (partial.total - partial.chapter.paragraphs.length) : 0;
    check(
      'progress reports the translated part of a chapter while the rest is translated',
      partial !== null &&
        partialBody > 0 &&
        partial.chapter.translatedTitle === `${TRANSLATION_MARK}${partial.chapter.title}` &&
        partial.chapter.paragraphs.every((paragraph, index) =>
          paragraph.translated === (index < partialBody ? `${TRANSLATION_MARK}${paragraph.original}` : '')),
      { translated: partial?.translated, total: partial?.total, bodyParagraphsShown: partialBody },
    );
    check(
      'progress carries the chapter text only for a page that asks for it',
      countsOnly.status === 200 && countsOnly.json.state === 'translating' && !('chapter' in countsOnly.json),
      { state: countsOnly.json?.state, keys: Object.keys(countsOnly.json ?? {}) },
    );
    const retried = await retrying;
    check(
      'the same chapter translates on the next attempt after a failure',
      retried.status === 200 && chapterIsTranslated(retried.json),
      { status: retried.status, error: retried.json?.error },
    );
    const retriedIds = provider.calls.slice(callsBeforeRetry).flatMap((call) => call.ids);
    check(
      'a retry does not ask the provider again for the part that was answered before the failure',
      answeredPart.length > 0 && retriedIds.length > 0 && retriedIds.every((id) => !answeredPart.includes(id)),
      { answeredBeforeFailure: answeredPart.length, askedOnRetry: retriedIds.length },
    );
    const idle = await askProgress({ url: fourthUrl, have: 0 });
    const foreignProgress = await askProgress({ url: `http://127.0.0.1:${provider.port}/?next=${fourthUrl}` });
    check(
      'progress is idle for a finished chapter and refuses a URL outside the supported sites',
      idle.json?.state === 'idle' && !('chapter' in idle.json) && foreignProgress.status === 400,
      { finished: idle.json, foreign: foreignProgress.status },
    );
    await stopApp();

    // Phase 3: with the prefetch setting off, the reader must not translate ahead.
    await setSettings({ prefetch_next_chapter_enabled: 'false' });
    launchApp();
    await waitForReader();
    const callsBeforeDisabled = provider.calls.length;
    const disabled = await reader({ method: 'POST', pathname: '/api/prefetch', body: { url: retried.json.nextUrl } });
    await sleep(PROVIDER_DELAY_MS + 1500);
    check(
      'prefetch does nothing when the setting is off',
      disabled.status === 200 && disabled.json.started === false && provider.calls.length === callsBeforeDisabled,
      { response: disabled.json, providerCalls: provider.calls.length - callsBeforeDisabled },
    );

    // The page itself, in a real browser. Prefetch is off here, so reading a translated
    // chapter spends nothing.
    if (fs.existsSync(CHROME)) {
      const browser = await openPhoneBrowser();
      try {
        // The page asks the Mac for the missing title and redraws the row when it is there.
        const callsBeforePage = provider.calls.length;
        await browser.open('#/');
        await browser.until('the library to render', "document.querySelectorAll('.row').length > 0");
        await browser.until('the translated title', "document.querySelector('.row-original') !== null").catch(() => null);
        const row = await browser.evaluate(
          "({ title: document.querySelector('.row-title').textContent, original: document.querySelector('.row-original')?.textContent })",
        );
        const pageTitleRequests = provider.calls.slice(callsBeforePage).map((call) => call.ids);
        check(
          'browser: the library page gets the work title translated and shows it above the original',
          row.title === `${TRANSLATION_MARK}${novel.title}` &&
            row.original === novel.title &&
            pageTitleRequests.length === 1 &&
            pageTitleRequests[0].join() === 'title' &&
            !(await browser.evaluate(OVERFLOWS)),
          { ...row, providerRequests: pageTitleRequests, screenshot: await browser.screenshot('library') },
        );
        const callsBeforeReading = provider.calls.length;

        await browser.evaluate("document.querySelector('.row').click()");
        await browser.until('the chapter list to render', "document.querySelectorAll('.row-number').length > 0");
        const listed = await browser.evaluate(
          "({ rows: document.querySelectorAll('.row').length, badges: [...document.querySelectorAll('.badge')].map((badge) => badge.textContent) })",
        );
        check(
          'browser: tapping the work shows four translated chapters, labelled in the app language',
          listed.rows === 4 &&
            listed.badges.length === 4 &&
            listed.badges.every((badge) => badge === '번역됨') &&
            !(await browser.evaluate(OVERFLOWS)),
          { ...listed, screenshot: await browser.screenshot('chapters') },
        );

        await browser.evaluate("document.querySelectorAll('.row')[2].click()");
        await browser.until('the chapter to render', "document.querySelectorAll('.paragraph').length > 0");
        const shown = await browser.evaluate(
          "({ title: document.querySelector('.chapter-title').textContent, paragraphs: document.querySelectorAll('.paragraph').length })",
        );
        check(
          'browser: tapping a chapter shows its translated title and every paragraph',
          shown.title === `${TRANSLATION_MARK}${third.json.title}` &&
            shown.paragraphs === third.json.paragraphs.length &&
            !(await browser.evaluate(OVERFLOWS)),
          { ...shown, expected: third.json.paragraphs.length, screenshot: await browser.screenshot('chapter') },
        );

        // Reading controls. A tap in the middle shows or hides the bars, a tap near an
        // edge turns one page, and the toolbar shows where the reader is.
        const barsHidden = "document.body.classList.contains('chrome-hidden')";
        const status = "document.getElementById('toolbar-status').textContent";
        const statusAtTop = await browser.evaluate(status);
        check(
          'browser: the toolbar shows the chapter number, how much is read, and both neighbor chapters',
          statusAtTop === `${third.json.chapterNumber}화 · 0%` &&
            (await browser.evaluate(
              "!document.getElementById('toolbar').hidden && document.getElementById('toolbar-prev').hash.startsWith('#/read/') && document.getElementById('toolbar-next').hash.startsWith('#/read/')",
            )),
          { status: statusAtTop },
        );
        await browser.tap(0.5);
        const hiddenAfterTap = await browser.evaluate(barsHidden);
        await browser.until('the bars to fade out', "getComputedStyle(document.getElementById('toolbar')).opacity === '0'");
        const textOnly = await browser.screenshot('chapter-text-only');
        await browser.tap(0.5);
        check(
          'browser: a tap in the middle hides the bars and the next tap shows them',
          hiddenAfterTap && !(await browser.evaluate(barsHidden)),
          { screenshot: textOnly },
        );
        // The bars are shown, so the text under the toolbar is not counted as read.
        const pageStep = (844 - (await browser.evaluate("document.getElementById('toolbar').offsetHeight"))) * 0.88;
        await browser.tap(0.9);
        const forward = await browser
          .until('one page forward', `Math.abs(window.scrollY - ${pageStep}) < 2`)
          .then(() => true, () => false);
        const hiddenWhilePaging = await browser.evaluate(barsHidden);
        const statusAfterPage = await browser.evaluate(status);
        await browser.tap(0.1);
        const backward = await browser.until('one page back', 'window.scrollY === 0').then(() => true, () => false);
        check(
          'browser: a tap near the right edge turns one page forward, and one near the left edge turns it back',
          forward && backward && hiddenWhilePaging && statusAfterPage !== statusAtTop,
          { scrolledTo: forward ? pageStep : await browser.evaluate('window.scrollY'), statusAfterPage },
        );

        // The place in the chapter is kept on the device. Leaving the chapter must not
        // change it: Back scrolls and re-lays the page before the chapter is replaced.
        const savedPlace = `(JSON.parse(localStorage.getItem('lastRead') || '{}')[${JSON.stringify(`${site}:${novelId}`)}] || {}).paragraph`;
        const pixelsBelowBar = (paragraph) => browser.evaluate(
          `(() => { const node = document.querySelector('.paragraph[data-index="${paragraph}"]'); return Math.round(node.getBoundingClientRect().top - document.getElementById('bar').offsetHeight); })()`,
        );
        await browser.evaluate('window.scrollTo(0, 2600)');
        await sleep(1000);
        const savedParagraph = await browser.evaluate(savedPlace);
        await browser.evaluate('history.back()');
        await browser.until('the chapter list after Back', "document.querySelectorAll('.row-number').length > 0");
        await sleep(600);
        const savedAfterBack = await browser.evaluate(savedPlace);
        await browser.evaluate('history.forward()');
        await browser.until('the chapter after Forward', "document.querySelectorAll('.paragraph').length > 0");
        const afterForward = savedParagraph > 0 ? await pixelsBelowBar(savedParagraph) : null;
        check(
          'browser: leaving a chapter with Back keeps its saved place, and coming back returns to it',
          savedParagraph > 0 && savedAfterBack === savedParagraph && afterForward >= 0 && afterForward <= 16,
          { paragraph: savedParagraph, afterBack: savedAfterBack, pixelsBelowBar: afterForward },
        );
        await browser.evaluate('window.beforeReload = true; location.reload()');
        await browser.until(
          'the chapter to render after the reload',
          "window.beforeReload === undefined && document.querySelectorAll('.paragraph').length > 0",
        );
        const restored = await pixelsBelowBar(savedParagraph);
        check(
          'browser: a reloaded chapter returns to the paragraph that was being read',
          savedParagraph > 0 && restored >= 0 && restored <= 16 && (await browser.evaluate('window.scrollY')) > 0,
          { paragraph: savedParagraph, pixelsBelowBar: restored, screenshot: await browser.screenshot('chapter-restored') },
        );

        // The toggle is in the display options, which open from the bar.
        await browser.evaluate("document.getElementById('reader-options').click()");
        const optionsOpen = await browser.evaluate("!document.getElementById('options-panel').hidden");
        await browser.evaluate("document.getElementById('toggle-original').click()");
        const originals = await browser.evaluate("document.querySelectorAll('.paragraph-original').length");
        check(
          'browser: the original toggle in the display options shows the source under every paragraph',
          optionsOpen && originals === third.json.paragraphs.length && !(await browser.evaluate(OVERFLOWS)),
          { optionsOpen, originals, screenshot: await browser.screenshot('chapter-original') },
        );

        await browser.evaluate("document.querySelector('.pager-prev').click()");
        await browser.until(
          'the previous chapter to render',
          `document.querySelector('.chapter-title')?.textContent === ${JSON.stringify(`${TRANSLATION_MARK}${second.json.title}`)}`,
        );
        await browser.evaluate("document.getElementById('toolbar-next').click()");
        const toolbarLeads = await browser.until(
          'the next chapter to render',
          `document.querySelector('.chapter-title')?.textContent === ${JSON.stringify(`${TRANSLATION_MARK}${third.json.title}`)}`,
        ).then(() => true, () => false);
        check(
          'browser: the chapter links at the end of the text and in the toolbar open chapters from the cache',
          toolbarLeads && provider.calls.length === callsBeforeReading,
          { providerCalls: provider.calls.length - callsBeforeReading },
        );

        // An untranslated chapter. The provider is slowed down so that every state of
        // the page lasts long enough to be seen.
        provider.state.delayMs = 2500;
        await browser.open(`#/read/${encodeURIComponent(retried.json.nextUrl)}`);
        const announced = await browser.until(
          'the page to say that the chapter is not translated',
          "document.querySelector('.notice-title')?.textContent === '미번역' && document.querySelector('.notice-percent').textContent",
        ).catch(() => null);
        check(
          'browser: an untranslated chapter is announced with the translated percentage',
          /^번역 \d+%$/.test(announced ?? '') &&
            (await browser.evaluate("document.querySelector('.progress')?.getAttribute('role') === 'progressbar'")),
          { percent: announced, screenshot: await browser.screenshot('untranslated') },
        );
        await browser.until(
          'Read Now to be offered',
          "document.querySelector('.read-now')?.getAttribute('aria-disabled') === 'false'",
        );
        await browser.evaluate("document.querySelector('.read-now').click()");
        await browser.until('the translated part to render', "document.querySelectorAll('.paragraph').length > 0");
        const early = await browser.evaluate(
          "({ paragraphs: document.querySelectorAll('.paragraph').length, running: document.querySelector('.chapter-progress-text')?.textContent, untranslated: [...document.querySelectorAll('.paragraph')].filter((node) => node.lang === 'ja' && node.textContent.trim()).length, toolbar: !document.getElementById('toolbar').hidden })",
        );
        const liveShot = await browser.screenshot('reading-while-translating');
        await browser.evaluate('window.scrollTo(0, 240)');
        await browser.until('the whole chapter to arrive', "document.querySelector('.pager') !== null");
        const late = await browser.evaluate(
          "({ paragraphs: document.querySelectorAll('.paragraph').length, running: document.querySelector('.chapter-progress') !== null, ordered: [...document.querySelectorAll('.paragraph')].every((node, index) => Number(node.dataset.index) === index), scrollY: window.scrollY })",
        );
        const fifth = await reader({ method: 'POST', pathname: '/api/chapter', body: { url: retried.json.nextUrl } });
        provider.state.delayMs = PROVIDER_DELAY_MS;
        check(
          'browser: Read Now shows the translated part, and the rest is added below without moving the text',
          early.paragraphs > 0 &&
            early.paragraphs < late.paragraphs &&
            /^번역 중 · \d+%$/.test(early.running ?? '') &&
            early.untranslated === 0 &&
            early.toolbar &&
            late.paragraphs === fifth.json.paragraphs.length &&
            late.ordered &&
            !late.running &&
            late.scrollY === 240,
          { early, late, expected: fifth.json.paragraphs.length, screenshot: liveShot },
        );
      } finally {
        await browser.close();
      }
    } else {
      console.log(`SKIP  browser checks (no Chrome at ${CHROME})`);
    }

    // The title is translated once: by the page above, or by this request when no
    // browser ran. A request with nothing missing reaches no provider.
    const callsBeforeAsking = provider.calls.length;
    await askForTitles();
    const titled = await waitFor('the work title to be translated', async () => {
      const entry = (await reader({ pathname: '/api/library' })).json.find(sameWork);
      return entry?.translatedTitle ? entry : null;
    }, 30_000, 300).catch(() => null);
    const nothingMissing = await askForTitles();
    await sleep(PROVIDER_DELAY_MS + 500);
    const titleRequests = provider.calls.slice(callsBeforeTitles).filter((call) => call.ids.join() === 'title');
    check(
      'a work title is translated by one provider request, and a later request finds nothing missing',
      titled?.translatedTitle === `${TRANSLATION_MARK}${novel.title}` &&
        titleRequests.length === 1 &&
        nothingMissing.json?.missing === 0,
      { title: titled?.translatedTitle, titleRequests: titleRequests.length, later: nothingMissing.json, callsHere: provider.calls.length - callsBeforeAsking },
    );

    // A completed chapter must not be bought again when the cache no longer matches it,
    // as after batch translation or a changed model or prompt. Only the heading, which
    // is not stored with the chapter, may be requested.
    await sql('DELETE FROM translation_cache;');
    const callsBeforeReopen = provider.calls.length;
    const reopened = await reader({ method: 'POST', pathname: '/api/chapter', body: { url: firstChapterUrl } });
    const reopenRequests = provider.calls.slice(callsBeforeReopen).map((call) => call.ids);
    check(
      'a completed chapter is served from storage when the cache does not match',
      reopened.status === 200 &&
        chapterIsTranslated(reopened.json) &&
        reopenRequests.flat().every((id) => id === 'title' || id === 'subtitle'),
      { status: reopened.status, providerRequests: reopenRequests },
    );

    // The listener follows the saved settings while the app runs. "Reset all" removes
    // the setting the same way, and must not leave the reader served.
    const readerRefuses = () =>
      reader({ pathname: '/', timeoutMs: 1500 }).then(() => false, (error) => error.code === 'ECONNREFUSED');
    await setSettings({ remote_reader_enabled: 'false' });
    const stoppedAt = Date.now();
    const stopped = await waitFor('the reader to stop', readerRefuses, 45_000, 1000).then(() => true, () => false);
    check('reader stops without a restart after its setting is turned off', stopped, {
      seconds: Math.round((Date.now() - stoppedAt) / 1000),
    });
    await setSettings({ remote_reader_enabled: 'true' });
    const startedAgainAt = Date.now();
    const startedAgain = await waitFor(
      'the reader to start again',
      async () => (await reader({ pathname: '/', timeoutMs: 1500 })).status === 200,
      45_000,
      1000,
    ).then(() => true, () => false);
    check('reader starts without a restart after its setting is turned on', startedAgain, {
      seconds: Math.round((Date.now() - startedAgainAt) / 1000),
    });
  } finally {
    await stopApp();
    await provider.close();
    appLog.end();
    fs.rmSync(home, { recursive: true, force: true });
  }

  const failed = checks.filter((entry) => !entry.passed);
  const commit = (await execFileAsync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'])).stdout.trim();
  const dirty = (await execFileAsync('git', ['-C', repoRoot, 'status', '--porcelain'])).stdout.trim() !== '';
  fs.writeFileSync(reportPath, `${JSON.stringify({
    ranAt: new Date().toISOString(),
    commit: dirty ? `${commit}+uncommitted` : commit,
    firstChapterUrl,
    providerRequests: provider.calls.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
  }, null, 2)}\n`);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed. Report: ${path.relative(repoRoot, reportPath)}`);
  if (failed.length > 0) process.exitCode = 1;
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

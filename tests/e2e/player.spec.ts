import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import { torrent } from '../fixtures';

test('failed priority probes expire a previous download wait', async ({ page }) => {
  const { calls } = await setup(page, { priorityWaiting: true, partial: true });
  const video = page.locator('video');
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(3);
  await page.clock.install();
  await video.evaluate((v: HTMLVideoElement) => {
    Object.defineProperty(v, 'readyState', { configurable: true, value: 2 });
    v.dispatchEvent(new Event('waiting'));
  });
  await expect(page.locator('.watch-buffering')).toHaveText('Waiting for download…');
  await page.route('**/v1/priority/**', (route) => route.abort());
  await page.clock.fastForward(2000);
  await expect(page.locator('.watch-buffering')).toHaveText('Buffering…');
  await page.clock.fastForward(8500);
  await expect
    .poll(() => calls.filter((c) => c.method === 'POST' && c.url.includes('/play/')).length)
    .toBe(2);
});

test('media error recovery preserves selected captions and speed', async ({ page }) => {
  const { calls } = await setup(page, { subtitles: true });
  await page.getByRole('button', { name: 'Subtitles', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'English', exact: true }).click();
  await expect
    .poll(() =>
      page.locator('video').evaluate((v: HTMLVideoElement) => v.textTracks[0]?.cues?.length),
    )
    .toBe(1);
  await page.getByLabel('Playback speed', { exact: true }).selectOption('1.5');
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.playbackRate))
    .toBe(1.5);
  await page.locator('video').evaluate((v: HTMLVideoElement) => {
    Object.defineProperty(v, 'error', { configurable: true, value: { code: 2 } });
    v.dispatchEvent(new Event('error'));
  });
  await expect
    .poll(() => calls.filter((c) => c.method === 'POST' && c.url.includes('/play/')).length)
    .toBe(2);
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(2);
  const recovered = await page
    .locator('video')
    .evaluate((v: HTMLVideoElement) => ({ mode: v.textTracks[0]?.mode, rate: v.playbackRate }));
  expect(recovered).toEqual({ mode: 'showing', rate: 1.5 });
});

test('media error budget renews after playback makes progress', async ({ page }) => {
  const { calls } = await setup(page);
  const fail = async (at: number) => {
    // Inject a network failure at a known playback position without racing a real seek.
    // Real decoding and seeking are covered by the playback integration tests below.
    await page.locator('video').evaluate((v: HTMLVideoElement, at) => {
      Object.defineProperty(v, 'currentTime', { configurable: true, value: at });
      v.dispatchEvent(new Event('playing'));
      Object.defineProperty(v, 'error', { configurable: true, value: { code: 2 } });
      v.dispatchEvent(new Event('error'));
    }, at);
  };
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(2);
  await fail(5);
  await expect.poll(() => calls.filter((c) => c.method === 'POST').length).toBe(2);
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(2);
  await fail(5);
  await expect.poll(() => calls.filter((c) => c.method === 'POST').length).toBe(3);
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(2);
  await fail(25);
  await expect.poll(() => calls.filter((c) => c.method === 'POST').length).toBe(4);
});

const nativeMedia = await readFile('tests/assets/playback.mp4');
// Synthetic 1920×800 H.264 video and 48 kHz, 5.1 DTS tone generated with FFmpeg.
const dtsMedia = await readFile('tests/assets/playback-dts.mkv');
const audioTrackMedia = await readFile('tests/assets/playback-audio-tracks.mkv');
const embeddedMedia = await readFile('tests/assets/playback-embedded.mkv');
async function setup(
  page: Page,
  options: {
    videoCount?: number;
    unavailable?: boolean;
    invalidMedia?: boolean;
    partial?: boolean;
    subtitles?: boolean;
    subtitlePending?: boolean;
    mediaUnavailable?: boolean;
    priorityGate?: boolean;
    priorityWaiting?: boolean;
    dts?: boolean;
    multipleAudio?: boolean;
    embedded?: boolean;
    discard?: boolean;
    status?: number;
  } = {},
) {
  const matroska = options.dts || options.multipleAudio || options.embedded;
  const media = options.embedded
    ? embeddedMedia
    : options.multipleAudio
      ? audioTrackMedia
      : options.dts
        ? dtsMedia
        : nativeMedia;
  const verifiedEnd =
    options.embedded && options.partial ? Math.floor(media.length * 0.8) : media.length;
  const t = torrent({
    name: 'Northern Light',
    percentDone: 1,
    status: options.status ?? 0,
    files: [
      {
        name: `Northern Light/01 - The coast.${matroska ? 'mkv' : 'mp4'}`,
        length: media.length,
        bytesCompleted: options.partial ? Math.floor(media.length * 0.8) : media.length,
      },
      ...Array.from({ length: (options.videoCount ?? 1) - 1 }, (_, index) => ({
        name: `Northern Light/${String(index + 2).padStart(2, '0')} - ${
          index === 0 ? 'Into the woods' : 'The long way home from the northern coast'
        }.mp4`,
        length: media.length,
        bytesCompleted: media.length,
      })),
    ],
  });
  const subtitleIndex = t.files!.length;
  if (options.subtitles)
    t.files!.push({ name: 'Northern Light/01 - The coast.en.srt', length: 80, bytesCompleted: 80 });
  let subtitleAttempts = 0;
  let releaseMedia!: () => void;
  const mediaGate = new Promise<void>((resolve) => {
    releaseMedia = resolve;
  });
  const rpcCalls: {
    method: string;
    arguments: { fields?: string[]; 'priority-high'?: number[]; 'files-unwanted'?: number[] };
  }[] = [];
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  function skipFiles(indices: number[]) {
    t.fileStats ??= [];
    const stats = t.fileStats;
    for (const index of indices) {
      stats[index] = {
        bytesCompleted: t.files![index].bytesCompleted,
        priority: stats[index]?.priority ?? 0,
        wanted: false,
      };
    }
  }
  await page.route('**/full-speed.json*', (route) => route.fulfill({ status: 404 }));
  await page.route(/\/rpc$/, async (route) => {
    const body = route.request().postDataJSON();
    rpcCalls.push(body);
    let args = {};
    if (body.method === 'session-get') args = { 'rpc-version': 18, version: '4.1.3' };
    if (body.method === 'torrent-get') args = { torrents: [t] };
    if (body.method === 'torrent-set' && body.arguments['files-unwanted'])
      skipFiles(body.arguments['files-unwanted']);
    if (body.method === 'session-stats') args = { downloadSpeed: 0, uploadSpeed: 0 };
    await route.fulfill({ json: { result: 'success', arguments: args } });
  });
  await page.route('**/v1/**', async (route) => {
    calls.push({
      url: route.request().url(),
      method: route.request().method(),
      headers: await route.request().allHeaders(),
    });
    if (options.unavailable) return route.abort();
    const path = new URL(route.request().url()).pathname;
    const headers = {
      'Access-Control-Allow-Origin': 'http://127.0.0.1:5178',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'X-Drift-Stream, Range, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
      'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges',
    };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (path === '/v1/status')
      return route.fulfill({ json: { discardFileData: options.discard === true }, headers });
    if (path.includes('/discard/')) {
      skipFiles([Number(path.split('/').at(-1))]);
      return route.fulfill({ json: { verificationQueued: true }, headers });
    }
    if (path.includes('/play/'))
      return route.fulfill({
        json: {
          version: 1,
          src: `${path.replace('/play/', '/media/')}?ticket=${'t'.repeat(43)}`,
          type: 'video/mp4',
          length: media.length,
          ...(options.priorityGate || options.priorityWaiting
            ? { priority: `${path.replace('/play/', '/priority/')}?ticket=${'t'.repeat(43)}` }
            : {}),
          subtitles: options.subtitles
            ? [
                {
                  index: subtitleIndex,
                  label: 'en',
                  language: 'en',
                  src: `${path.replace('/play/', '/subtitles/')}/${subtitleIndex}?ticket=${'t'.repeat(43)}`,
                },
              ]
            : [],
        },
        headers: {
          ...headers,
          'Set-Cookie': `drift_media=fixture-session; Path=${path.replace('/play/', '/media/')}; HttpOnly; SameSite=Strict`,
        },
      });
    if (new URL(route.request().url()).searchParams.get('ticket') !== 't'.repeat(43))
      return route.fulfill({ status: 401, headers });
    if (path.includes('/priority/')) {
      releaseMedia();
      return route.fulfill({ json: { pending: true, firstPieceReady: false }, headers });
    }
    if (path.includes('/subtitles/')) {
      subtitleAttempts++;
      if (options.subtitlePending && subtitleAttempts === 1)
        return route.fulfill({ status: 409, headers });
      return route.fulfill({
        body: 'WEBVTT\n\n00:00:00.000 --> 00:00:50.000\nThe coast — English captions.\n\n',
        headers: { ...headers, 'Content-Type': 'text/vtt; charset=utf-8' },
      });
    }
    if (options.mediaUnavailable) return route.fulfill({ status: 503, headers });
    if (options.priorityGate && route.request().method() === 'GET') await mediaGate;
    if (options.invalidMedia)
      return route.fulfill({
        body: Buffer.from('invalid video data'),
        headers: { ...headers, 'Content-Type': 'video/mp4' },
      });
    const range = route
      .request()
      .headers()
      .range?.match(/bytes=(\d+)-(\d*)/);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(verifiedEnd - 1, Number(range[2])) : verifiedEnd - 1;
    if (start >= verifiedEnd) {
      await mediaGate;
      return route.fulfill({ status: 503, headers }).catch(() => {});
    }
    await route.fulfill({
      status: range ? 206 : 200,
      body: media.subarray(start, end + 1),
      headers: {
        ...headers,
        'Content-Type': matroska ? 'video/x-matroska' : 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start + 1),
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${media.length}` } : {}),
      },
    });
  });
  await page.goto('/');
  await expect(page.locator('.torrent-row')).toHaveCount(1);
  await page.locator('.torrent-row').click();
  await page.getByRole('button', { name: 'Watch video', exact: true }).click();
  return { t, calls, rpcCalls, releaseMedia };
}

test('real playback, Video.js controls, resume, keyboard and close cleanup', async ({ page }) => {
  const { calls } = await setup(page);
  const video = page.locator('.drift-player video');
  await expect(video).toBeVisible();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(2);
  await video.click({ position: { x: 90, y: 70 } });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await video.click({ position: { x: 90, y: 70 } });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.locator('.watch-big-play')).toBeVisible();
  const alignment = await page.locator('.watch-big-play').evaluate((button) => {
    const b = button.getBoundingClientRect();
    const icon = button.querySelector('svg')!.getBoundingClientRect();
    return {
      x: icon.x + icon.width / 2 - (b.x + b.width / 2),
      y: icon.y + icon.height / 2 - (b.y + b.height / 2),
    };
  });
  expect(alignment.x).toBeCloseTo(0, 1);
  expect(alignment.y).toBeCloseTo(0, 1);
  await page.getByRole('button', { name: 'Seek forward 10 seconds', exact: true }).click();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(9);
  await page.getByRole('button', { name: 'Seek forward 10 seconds', exact: true }).click();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(19);
  await video.evaluate((v: HTMLVideoElement) => v.pause());
  const beforeBackward = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await page.getByRole('button', { name: 'Seek backward 10 seconds', exact: true }).click();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeLessThan(beforeBackward - 8);
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    const colors = await page.evaluate(() => ({
      controls: getComputedStyle(document.querySelector('.watch-controls')!).backgroundColor,
      header: getComputedStyle(document.querySelector('.player-dialog .modal-header')!)
        .backgroundColor,
    }));
    expect(colors.controls).toBe(colors.header);
    await page.screenshot({ path: `test-results/player-themed-${colorScheme}.png` });
  }
  await page.screenshot({ path: 'test-results/player-desktop.png' });
  await video.evaluate((v: HTMLVideoElement) => {
    v.currentTime = 25;
  });
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(24);
  await page.getByRole('combobox', { name: 'Playback speed' }).selectOption('1.5');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(1.5);
  await page.getByRole('button', { name: 'Mute', exact: true }).click();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
  await video.evaluate((v: HTMLVideoElement) => v.addTextTrack('subtitles', 'English', 'en'));
  await page.getByRole('button', { name: 'Subtitles', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'English', exact: true }).click();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.textTracks[0]?.mode))
    .toBe('showing');
  await page.getByRole('button', { name: 'Close dialog' }).click();
  await expect(video).toHaveCount(0);
  let releaseMedia!: () => void;
  const metadataGate = new Promise<void>((resolve) => {
    releaseMedia = resolve;
  });
  await page.route('**/v1/media/**', async (route) => {
    if (route.request().method() === 'GET') await metadataGate;
    await route.fallback();
  });
  await page.getByRole('button', { name: 'Watch video', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Pick up where you left off' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume from 0:25' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Start over', exact: true })).toBeEnabled();
  const resumeGeometry = await page.locator('.watch-canvas').evaluate((canvas) => {
    const bounds = canvas.getBoundingClientRect();
    const overlay = canvas.querySelector('.watch-resume')!.getBoundingClientRect();
    return {
      uncovered: bounds.bottom - overlay.bottom,
      height: canvas.clientHeight,
      controls: getComputedStyle(canvas.querySelector('.watch-controls')!).visibility,
    };
  });
  expect(resumeGeometry.uncovered).toBeCloseTo(0, 0);
  expect(resumeGeometry.controls).toBe('hidden');
  await page.getByRole('button', { name: 'Resume from 0:25' }).click();
  await expect(page.getByRole('heading', { name: 'Pick up where you left off' })).toHaveCount(0);
  releaseMedia();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(24);
  await expect
    .poll(() => page.locator('.watch-canvas').evaluate((canvas) => canvas.clientHeight))
    .toBe(resumeGeometry.height);
  await page.locator('.watch-heading h2').click();
  await page.keyboard.press('k');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.locator('.player-dialog')).toHaveCount(0);
  expect(calls.some((c) => c.method === 'POST' && c.headers['x-drift-stream'] === '1')).toBe(true);
});

test('startup missing data is explicitly prioritized before metadata or playback can start', async ({
  page,
}) => {
  const { calls } = await setup(page, { priorityGate: true, partial: true });
  await expect
    .poll(() => calls.some((c) => c.method === 'POST' && c.url.includes('/v1/priority/')))
    .toBe(true);
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0.2);
});

test('temporary startup HTTP failures are retried and never reported as unsupported codecs', async ({
  page,
}) => {
  const { calls, rpcCalls } = await setup(page, { mediaUnavailable: true, partial: true });
  await expect(page.getByRole('alert')).toContainText('Video data is temporarily unavailable');
  await expect(page.getByRole('alert')).not.toContainText('format can’t play');
  expect(calls.filter((c) => c.method === 'POST' && c.url.includes('/v1/play/'))).toHaveLength(3);
  const monitorCalls = () =>
    rpcCalls.filter(
      (c) =>
        c.method === 'torrent-get' &&
        c.arguments.fields?.length === 2 &&
        c.arguments.fields.includes('files'),
    ).length;
  const count = monitorCalls();
  await page.waitForTimeout(3300);
  expect(monitorCalls()).toBe(count);
});

test('matching subtitle files are discovered and rendered as native text tracks', async ({
  page,
}) => {
  const { calls } = await setup(page, { subtitles: true });
  const subtitles = page.getByRole('button', { name: 'Subtitles', exact: true });
  await subtitles.click();
  await expect(page.getByRole('menu', { name: 'Subtitles' })).toBeVisible();
  await page.locator('.watch-heading h2').click();
  await expect(subtitles).toHaveAttribute('aria-expanded', 'false');
  await subtitles.click();
  await page.getByRole('menuitemradio', { name: 'English', exact: true }).click();
  await expect
    .poll(() =>
      page.locator('video').evaluate((v: HTMLVideoElement) => v.textTracks[0]?.cues?.length),
    )
    .toBe(1);
  await expect
    .poll(() =>
      page
        .locator('video')
        .evaluate((v: HTMLVideoElement) => (v.textTracks[0]?.activeCues?.[0] as VTTCue)?.text),
    )
    .toBe('The coast — English captions.');
  await page.screenshot({ path: 'test-results/player-subtitles.png' });
  expect(calls.some((c) => c.url.includes('/v1/subtitles/') && c.method === 'GET')).toBe(true);
  await page.getByRole('button', { name: 'Subtitles', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Off', exact: true }).click();
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.textTracks[0]?.mode))
    .toBe('disabled');
});

test('a selected subtitle waits for verified data and loads when it arrives', async ({ page }) => {
  const { calls } = await setup(page, { subtitles: true, subtitlePending: true });
  await page.getByRole('button', { name: 'Subtitles', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'English', exact: true }).click();
  await expect(page.locator('.watch-subtitle-status')).toContainText(
    'Waiting for subtitles to download',
  );
  await expect
    .poll(() =>
      page.locator('video').evaluate((v: HTMLVideoElement) => v.textTracks[0]?.cues?.length),
    )
    .toBe(1);
  await expect(page.locator('.watch-subtitle-status')).toHaveCount(0);
  expect(calls.filter((c) => c.url.includes('/v1/subtitles/') && c.method === 'GET')).toHaveLength(
    2,
  );
  await page.getByRole('button', { name: 'Close dialog' }).click();
  const count = calls.length;
  await page.waitForTimeout(2200);
  expect(calls.length).toBe(count);
});

test('closing while subtitles are missing cancels their retry', async ({ page }) => {
  const { calls } = await setup(page, { subtitles: true, subtitlePending: true });
  await page.getByRole('button', { name: 'Subtitles', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'English', exact: true }).click();
  await expect(page.locator('.watch-subtitle-status')).toContainText('Waiting for subtitles');
  await page.getByRole('button', { name: 'Close dialog' }).click();
  await page.waitForTimeout(2200);
  expect(calls.filter((c) => c.url.includes('/v1/subtitles/') && c.method === 'GET')).toHaveLength(
    1,
  );
});

test('a confirmed missing-piece wait keeps the current stream instead of restarting it', async ({
  page,
}) => {
  const { calls } = await setup(page, { priorityWaiting: true, partial: true });
  const video = page.locator('video');
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(3);
  await page.clock.install();
  await video.evaluate((v: HTMLVideoElement) => {
    Object.defineProperty(v, 'readyState', { configurable: true, value: 2 });
    v.dispatchEvent(new Event('waiting'));
  });
  await expect(page.locator('.watch-buffering')).toHaveText('Waiting for download…');
  await page.clock.fastForward(8500);
  expect(calls.filter((c) => c.method === 'POST' && c.url.includes('/v1/play/'))).toHaveLength(1);
  await page.getByRole('button', { name: 'Close dialog' }).click();
});

test('fullscreen fills the video area and overlays controls that hide and wake on activity', async ({
  page,
}) => {
  await setup(page);
  const enabled = await page.evaluate(
    () =>
      document.fullscreenEnabled ||
      (document as Document & { webkitFullscreenEnabled?: boolean }).webkitFullscreenEnabled,
  );
  test.skip(!enabled, 'This browser uses native video fullscreen instead of element fullscreen');
  const video = page.locator('.drift-player video');
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(2);
  const enterFullscreen = page.getByRole('button', { name: 'Enter fullscreen', exact: true });
  await enterFullscreen.hover();
  await expect(enterFullscreen).toHaveCSS('cursor', 'pointer');
  await page.keyboard.press('f');
  const canvas = page.locator('.watch-canvas');
  const controls = page.locator('.watch-controls');
  await expect(canvas).toHaveClass(/watch-fullscreen/);
  const geometry = await canvas.evaluate((el) => {
    const v = el.querySelector('video')!.getBoundingClientRect();
    const c = el.querySelector('.watch-controls')!.getBoundingClientRect();
    return {
      videoTop: v.top,
      videoBottom: v.bottom,
      videoWidth: v.width,
      viewportHeight: innerHeight,
      viewportWidth: innerWidth,
      controlsTop: c.top,
      controlsBottom: c.bottom,
    };
  });
  expect(geometry.videoTop).toBeCloseTo(0, 0);
  expect(geometry.videoBottom).toBeCloseTo(geometry.viewportHeight, 0);
  expect(geometry.videoWidth).toBeCloseTo(geometry.viewportWidth, 0);
  expect(geometry.controlsTop).toBeLessThan(geometry.videoBottom);
  expect(geometry.controlsBottom).toBeCloseTo(geometry.videoBottom, 0);
  await page.mouse.move(120, 100);
  await page.keyboard.press('m');
  await expect(controls).toHaveCSS('opacity', '0', { timeout: 5000 });
  await expect(video).toHaveCSS('cursor', 'none');
  await page.mouse.move(180, 100);
  await expect(controls).toHaveCSS('opacity', '1');
  await expect(video).not.toHaveCSS('cursor', 'none');
  await video.click({ position: { x: 90, y: 70 } });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await page.waitForTimeout(2300);
  await expect(controls).toHaveCSS('opacity', '1');
  await video.click({ position: { x: 90, y: 70 } });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
  await page.getByRole('button', { name: 'Pause', exact: true }).focus();
  await page.keyboard.press('Tab');
  await page.waitForTimeout(2300);
  await expect(controls).toHaveCSS('opacity', '1');
  await expect(video).toHaveCSS('cursor', 'none');
  const exitFullscreen = page.getByRole('button', { name: 'Exit fullscreen', exact: true });
  await exitFullscreen.hover();
  await expect(exitFullscreen).toHaveCSS('cursor', 'pointer');
  await exitFullscreen.click();
  await expect(canvas).not.toHaveClass(/watch-fullscreen/);
});

test('buffering describes a browser wait without guessing which torrent bytes are missing', async ({
  page,
}) => {
  await setup(page, { partial: true });
  const video = page.locator('.drift-player video');
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(3);
  await video.evaluate((v: HTMLVideoElement) => {
    v.dispatchEvent(new Event('waiting'));
    v.dispatchEvent(new Event('canplay'));
  });
  await page.waitForTimeout(450);
  await expect(page.locator('.watch-buffering')).toHaveCount(0);
  await video.evaluate((v: HTMLVideoElement) => {
    Object.defineProperty(v, 'readyState', { configurable: true, value: 2 });
    v.dispatchEvent(new Event('waiting'));
  });
  await expect(page.locator('.watch-buffering')).toHaveText('Buffering…');
  await video.evaluate((v: HTMLVideoElement) => {
    Reflect.deleteProperty(v, 'readyState');
    v.dispatchEvent(new Event('canplay'));
  });
  await expect(page.locator('.watch-buffering')).toHaveCount(0);
});

test('a stuck stream reconnects and continues at the same position without a resume prompt', async ({
  page,
}) => {
  const { calls } = await setup(page);
  const video = page.locator('.drift-player video');
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(3);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
  await page.clock.install();
  await video.evaluate((v: HTMLVideoElement) => {
    Object.defineProperty(v, 'readyState', { configurable: true, value: 2 });
    Object.defineProperty(v, 'currentTime', { configurable: true, value: 25 });
    v.dispatchEvent(new Event('waiting'));
  });
  await page.clock.fastForward(8500);
  await expect.poll(() => calls.filter((c) => c.method === 'POST').length).toBe(2);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(24);
  await expect(page.getByRole('heading', { name: 'Pick up where you left off' })).toHaveCount(0);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
});

test('chooses a native audio track without restarting playback', async ({ page }) => {
  await page.addInitScript(() => {
    const tracks = Object.assign(
      [
        { label: 'English', language: 'en', enabled: true },
        { label: 'Commentary', language: 'en', enabled: false },
      ],
      {
        addEventListener() {},
        removeEventListener() {},
      },
    );
    Object.defineProperty(HTMLMediaElement.prototype, 'audioTracks', { get: () => tracks });
  });
  const { calls } = await setup(page);
  const audio = page.getByLabel('Audio track', { exact: true });
  await expect(audio).toHaveValue('0');
  await audio.selectOption({ label: 'Commentary' });
  await expect(audio).toHaveValue('1');
  const enabled = await page.locator('video').evaluate((video) => {
    const tracks = (video as HTMLVideoElement & { audioTracks: ArrayLike<{ enabled: boolean }> })
      .audioTracks;
    return Array.from(tracks, (track) => track.enabled);
  });
  expect(enabled).toEqual([false, true]);
  expect(
    calls.filter((call) => call.method === 'POST' && call.url.includes('/play/')),
  ).toHaveLength(1);
});

test('video file actions update the chosen file and show progress', async ({ page }) => {
  const { rpcCalls } = await setup(page, { videoCount: 2, partial: true });
  const library = page.getByRole('region', { name: 'Video files' });
  await expect(library.getByText('80% downloaded')).toBeVisible();
  await expect(library.getByText('Downloaded', { exact: true })).toBeVisible();
  const metaOffset = await library.getByText('80% downloaded').evaluate((status) => {
    const size = status.previousElementSibling!;
    return Math.abs(status.getBoundingClientRect().top - size.getBoundingClientRect().top);
  });
  expect(metaOffset).toBeLessThan(1);
  const file = library.getByRole('button', { name: /^02 - Into the woods/ });
  await file.press('Shift+F10');
  const menu = page.getByRole('dialog', { name: 'Video file actions' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(file).toBeFocused();
  await file.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true });
  await expect(menu).toBeVisible();
  await file.dispatchEvent('pointerup', { pointerType: 'touch', isPrimary: true });
  await file.dispatchEvent('click', { detail: 1 });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await file.click({ button: 'right' });
  await menu.getByRole('button', { name: 'High' }).click();
  await expect(menu.getByRole('button', { name: 'High' })).toHaveAttribute('aria-pressed', 'true');
  await menu.getByRole('button', { name: 'Skip download' }).click();
  await expect(menu).toHaveCount(0);
  await expect(library.getByText('· Skipped')).toHaveCount(0);
  await file.click({ button: 'right' });
  await expect(menu.getByRole('button', { name: 'Include in download' })).toBeVisible();
  expect(rpcCalls.some((call) => call.arguments['priority-high']?.join() === '1')).toBe(true);
  expect(rpcCalls.some((call) => call.arguments['files-unwanted']?.join() === '1')).toBe(true);
});

test('deleting file data from an active torrent requires only confirmation', async ({ page }) => {
  const { calls } = await setup(page, { videoCount: 2, discard: true, status: 4 });
  const file = page.getByRole('button', { name: /^02 - Into the woods/ });
  const requests = () =>
    calls.filter((call) => call.method === 'POST' && call.url.includes('/discard/'));
  await file.click({ button: 'right' });
  const action = page.getByRole('button', { name: 'Delete downloaded data…' });
  await action.click();
  const confirmation = page.getByRole('dialog', { name: 'Delete downloaded data?' });
  await expect(confirmation).toContainText('02 - Into the woods.mp4');
  expect(requests()).toHaveLength(0);
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirmation).toHaveCount(0);
  expect(requests()).toHaveLength(0);
  await file.click({ button: 'right' });
  await action.click();
  await confirmation.getByRole('button', { name: 'Delete data', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  expect(requests()).toHaveLength(1);
  expect(requests()[0].url).toMatch(/\/discard\/[a-f0-9]{40}\/1$/);
  await file.click({ button: 'right' });
  await expect(page.getByRole('button', { name: 'Include in download' })).toBeVisible();
});

test('the desktop file browser stays beside the video and marks the current file', async ({
  page,
}) => {
  await setup(page, { videoCount: 2 });
  await expect(page.getByRole('dialog', { name: 'Northern Light', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /^01 - The coast/ }).click();
  const next = page.getByRole('button', { name: 'Next video' });
  const files = page.getByRole('button', { name: 'Show video files' });
  await expect(next).toBeVisible();
  await expect(files).toBeVisible();
  const alignment = await next.evaluate((button) => {
    const sibling = button.nextElementSibling!;
    return button.getBoundingClientRect().top - sibling.getBoundingClientRect().top;
  });
  expect(alignment).toBeCloseTo(0, 0);
  const dialog = page.getByRole('dialog');
  const size = () =>
    dialog.evaluate((element) => ({
      width: element.clientWidth,
      height: element.clientHeight,
    }));
  const closedSize = await size();
  await files.click();
  const library = page.getByRole('region', { name: 'Video files' });
  await expect(library.getByRole('button', { name: /^01 - The coast/ })).toHaveAttribute(
    'aria-current',
    'true',
  );
  const separation = await library.evaluate((section) => {
    const player = section.previousElementSibling!.getBoundingClientRect();
    const panel = section.getBoundingClientRect();
    return { x: panel.left - player.right, y: panel.top - player.top };
  });
  expect(separation.x).toBeGreaterThanOrEqual(-1);
  expect(separation.y).toBeCloseTo(0, 0);
  await expect.poll(size).toEqual(closedSize);
  await files.click();
  await expect(library).toHaveCount(0);
  await expect.poll(size).toEqual(closedSize);
  let allowPreparation!: () => void;
  const preparation = new Promise<void>((resolve) => {
    allowPreparation = resolve;
  });
  await page.route('**/v1/play/**', async (route) => {
    if (route.request().method() === 'POST') await preparation;
    await route.fallback();
  });
  await next.click();
  try {
    await expect(page.getByRole('heading', { name: 'Preparing your video' })).toBeVisible();
    await expect.poll(size).toEqual(closedSize);
  } finally {
    allowPreparation();
  }
  await expect(page.getByRole('heading', { name: 'Preparing your video' })).toHaveCount(0);
  await expect.poll(size).toEqual(closedSize);
  await expect(page.locator('.watch-heading h2')).toHaveText('02 - Into the woods.mp4');
  await expect(next).toHaveCount(0);
});

test('multiple files, matching mobile theme, file switching and touch targets', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await setup(page, { videoCount: 10 });
  const chooser = page.getByRole('dialog', { name: 'Northern Light', exact: true });
  const list = chooser.getByRole('region', { name: 'Video files' }).getByRole('list');
  await expect(list.getByRole('listitem')).toHaveCount(10);
  expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  expect((await list.getByRole('button').first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.getByRole('button', { name: /^01 - The coast/ }).click();
  await expect(page.locator('.drift-player')).toBeVisible();
  await page.getByRole('button', { name: 'Show video files' }).click();
  await page.getByRole('button', { name: /^10 - The long way home/ }).click();
  await expect(page.locator('.watch-heading h2')).toHaveText(
    '10 - The long way home from the northern coast.mp4',
  );
  expect(
    await page.locator('.player-dialog').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await page.screenshot({ path: 'test-results/player-mobile.png' });
  const targets = await page
    .locator('.watch-control-row [role="button"]:visible')
    .evaluateAll((els) =>
      els.map((el) => ({
        label: el.getAttribute('aria-label'),
        w: el.getBoundingClientRect().width,
        h: el.getBoundingClientRect().height,
      })),
    );
  expect(targets.length).toBeGreaterThan(1);
  for (const t of targets) {
    expect(t.w, t.label || 'control').toBeGreaterThanOrEqual(44);
    expect(t.h, t.label || 'control').toBeGreaterThanOrEqual(44);
  }
});

for (const viewport of [
  { width: 320, height: 568 },
  { width: 667, height: 375 },
  { width: 768, height: 1024 },
]) {
  test(`file browsing keeps playback reachable at ${viewport.width}×${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => {
      const tracks = Object.assign(
        [
          { label: 'English', language: 'en', enabled: true },
          { label: 'Japanese', language: 'ja', enabled: false },
        ],
        { addEventListener() {}, removeEventListener() {} },
      );
      Object.defineProperty(HTMLMediaElement.prototype, 'audioTracks', { get: () => tracks });
    });
    await setup(page, { videoCount: 10, subtitles: true, discard: true });
    const file = page.getByRole('button', { name: /^03 - The long way home/ });
    await file.click();
    await expect(page.getByLabel('Audio track', { exact: true })).toHaveValue('0');
    const player = page.getByRole('dialog');
    const dimensions = () =>
      player.evaluate((dialog) => ({
        dialog: dialog.clientHeight,
        video: dialog.querySelector('video')!.clientHeight,
      }));
    const playback = await dimensions();
    expect(playback.video).toBeGreaterThan(100);
    await page.getByRole('button', { name: 'Show video files' }).click();
    await expect.poll(dimensions).toEqual(playback);
    const fullscreen = page.getByRole('button', { name: 'Enter fullscreen', exact: true });
    await fullscreen.click({ trial: true });
    await file.click({ button: 'right' });
    const menu = page.getByRole('dialog', { name: 'Video file actions' });
    await expect(menu).toBeVisible();
    expect((await menu.boundingBox())!.width).toBeLessThanOrEqual(280);
    await menu.getByRole('button', { name: 'Delete downloaded data…' }).click();
    const confirmation = page.getByRole('dialog', { name: 'Delete downloaded data?' });
    await confirmation.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Subtitles', exact: true }).click();
    await page.getByRole('menuitemradio', { name: 'Off', exact: true }).click();
    await expect(page.getByRole('menu', { name: 'Subtitles' })).toHaveCount(0);
    await page.getByRole('button', { name: /^02 - Into the woods/ }).click();
    await expect(page.getByRole('region', { name: 'Video files' })).toHaveCount(0);
    await expect(player).toHaveAccessibleName('02 - Into the woods.mp4');
  });
}

test('unavailable service has a useful retry state without losing the library', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await setup(page, { unavailable: true });
  await expect(page.getByRole('alert')).toContainText('The media service is not available');
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page.locator('.player-dialog')).toHaveCSS('opacity', '1');
  for (const width of [1104, 375]) {
    await page.setViewportSize({ width, height: 800 });
    const spacing = await page.locator('.player-dialog .modal-header').evaluate((header) => {
      const bounds = header.getBoundingClientRect();
      const close = header.querySelector('button')!.getBoundingClientRect();
      const label = header.querySelector('.watch-heading')!.getBoundingClientRect();
      return {
        top: close.top - bounds.top,
        bottom: bounds.bottom - close.bottom,
        left: label.left - bounds.left,
        right: bounds.right - close.right,
        width: close.width,
        height: close.height,
      };
    });
    expect(spacing.top).toBeGreaterThanOrEqual(8);
    expect(spacing.bottom).toBeGreaterThanOrEqual(8);
    expect(spacing.right).toBeCloseTo(spacing.left, 0);
    expect(spacing.width).toBeGreaterThanOrEqual(44);
    expect(spacing.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: `test-results/player-error-dark-${width}.png` });
  }
  await page.getByRole('button', { name: 'Close dialog' }).click();
  await expect(page.locator('.torrent-row')).toHaveCount(1);
});

test('unsupported media explains the browser limitation and preserves a retry path', async ({
  page,
}) => {
  await setup(page, { invalidMedia: true });
  await expect(page.getByRole('alert')).toContainText('This video format');
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
});

test('video hover action opens the player without selecting the torrent', async ({ page }) => {
  await setup(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('.player-dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Close inspector', exact: true }).click();
  const row = page.getByTestId('torrent-row').first();
  await row.hover();
  const watch = row.getByRole('button', { name: 'Watch video for Northern Light', exact: true });
  await expect(watch).toBeVisible();
  await watch.click();
  await expect(page.locator('.player-dialog')).toBeVisible();
  await expect(page.locator('.inspector')).toHaveCount(0);
});

test('player fits available dialog height without scrolling at short viewport sizes', async ({
  page,
}) => {
  await setup(page);
  await expect(page.locator('.drift-player video')).toBeVisible();
  for (const viewport of [
    { width: 1120, height: 896 },
    { width: 1440, height: 800 },
    { width: 900, height: 500 },
    { width: 375, height: 667 },
  ]) {
    await page.setViewportSize(viewport);
    await expect
      .poll(() =>
        page
          .locator('.player-dialog')
          .evaluate((dialog) => dialog.scrollHeight - dialog.clientHeight),
      )
      .toBeLessThanOrEqual(1);
    const controls = await page.locator('.watch-controls').boundingBox();
    expect(controls!.y + controls!.height).toBeLessThanOrEqual(viewport.height);
  }
});

test('the player groups file details within the height of the film icon', async ({ page }) => {
  await setup(page);
  await expect(page.locator('.drift-player video')).toBeVisible();
  for (const width of [1280, 320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 760 });
    const { title, download, torrent, heading, icon } = await page
      .locator('.watch-heading')
      .evaluate((element) => {
        const bounds = (selector: string) => {
          const { x, y, width, height } = element.querySelector(selector)!.getBoundingClientRect();
          return { x, y, width, height };
        };
        return {
          title: bounds('h2'),
          download: bounds('.watch-download'),
          torrent: bounds('p'),
          heading: bounds('.watch-title'),
          icon: bounds('.watch-mark'),
        };
      });
    expect(torrent.x).toBeCloseTo(title.x, 0);
    expect(download.y).toBeGreaterThan(title.y + title.height);
    expect(torrent.y + torrent.height / 2).toBeCloseTo(download.y + download.height / 2, 0);
    expect(download.x).toBeGreaterThan(torrent.x + torrent.width);
    expect(heading.height).toBeLessThanOrEqual(icon.height);
    expect(download.x + download.width).toBeLessThanOrEqual(width - 16);
  }
});

test('volume and mute survive reopening and a page reload', async ({ page }) => {
  await setup(page);
  const video = page.locator('.drift-player video');
  await expect(video).toBeVisible();
  await video.evaluate((v: HTMLVideoElement) => {
    v.volume = 0.23;
    v.muted = true;
  });
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem('drift.playback.audio.v1') || 'null')),
    )
    .toEqual({ volume: expect.closeTo(0.23, 5), muted: true });
  await page.getByRole('button', { name: 'Close dialog' }).click();
  await page.getByRole('button', { name: 'Watch video', exact: true }).click();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => ({ volume: v.volume, muted: v.muted })))
    .toEqual({ volume: expect.closeTo(0.23, 5), muted: true });
  await page.reload();
  await page.locator('.torrent-row').click();
  await page.getByRole('button', { name: 'Watch video', exact: true }).click();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => ({ volume: v.volume, muted: v.muted })))
    .toEqual({ volume: expect.closeTo(0.23, 5), muted: true });
  await page.getByRole('button', { name: 'Unmute', exact: true }).click();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => ({ volume: v.volume, muted: v.muted })))
    .toEqual({ volume: expect.closeTo(0.23, 5), muted: false });
});

test('native playback never downloads the optional format engine or WASM', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await setup(page);
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0.2);
  expect(requests.filter((url) => /format-engine|format-codecs|avbridge|\.wasm/.test(url))).toEqual(
    [],
  );
});

test('switches embedded audio and subtitles from verified ranges over HTTP', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'Exercises the browser path without native track enumeration.',
  );
  await page.addInitScript(() => {
    Object.defineProperty(window, 'isSecureContext', { value: false });
    Object.defineProperty(HTMLMediaElement.prototype, 'audioTracks', { get: () => undefined });
  });
  const { calls, releaseMedia } = await setup(page, {
    embedded: true,
    partial: true,
    subtitles: true,
  });
  page.once('close', releaseMedia);
  const video = page.locator('video');
  const audio = page.getByLabel('Audio track', { exact: true });
  await expect(audio.locator('option')).toHaveText(['Japanese', 'English']);
  await expect(audio).toHaveValue('0');
  await video.evaluate((element: HTMLVideoElement) => {
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    context.createMediaElementSource(element).connect(analyser).connect(context.destination);
    Object.assign(element, { trackAnalyser: analyser });
    void context.resume();
  });
  const frequency = () =>
    video.evaluate((element) => {
      const analyser = (element as HTMLVideoElement & { trackAnalyser: AnalyserNode })
        .trackAnalyser;
      const values = new Float32Array(analyser.frequencyBinCount);
      analyser.getFloatFrequencyData(values);
      const peak = values.indexOf(Math.max(...values));
      return Math.round((peak * analyser.context.sampleRate) / analyser.fftSize);
    });
  await expect.poll(frequency).toBeGreaterThan(400);
  await expect.poll(frequency).toBeLessThan(470);
  const showingCue = () =>
    video.evaluate((v: HTMLVideoElement) => {
      const track = Array.from(v.textTracks).find((item) => item.mode === 'showing');
      return (track?.cues?.[0] as VTTCue | undefined)?.text;
    });
  await page.getByRole('button', { name: 'Subtitles', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'English [Embedded]', exact: true }).click();
  await expect.poll(showingCue, { timeout: 25000 }).toBe('Embedded English captions.');

  await video.evaluate((v: HTMLVideoElement) => {
    v.pause();
    v.currentTime = 1.5;
  });
  await audio.selectOption({ label: 'English' });
  await expect(audio).toHaveValue('1', { timeout: 25000 });
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeCloseTo(1.5, 1);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(1.75);

  await expect.poll(frequency).toBeGreaterThan(840);
  await expect.poll(frequency).toBeLessThan(920);
  await expect.poll(showingCue).toBe('Embedded English captions.');

  await page.getByRole('button', { name: 'Subtitles', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'English', exact: true }).click();
  await expect.poll(showingCue).toBe('The coast — English captions.');
  await video.evaluate((element: HTMLVideoElement) => {
    element.currentTime = 40;
  });
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(40.2);
  await expect(audio).toHaveValue('1');
  await expect.poll(frequency).toBeGreaterThan(840);
  await page.getByRole('button', { name: 'Close dialog' }).click();
  releaseMedia();
  expect(
    calls.filter((call) => call.method === 'POST' && call.url.includes('/play/')),
  ).toHaveLength(1);
  expect(calls.some((call) => call.url.includes('/media/') && !!call.headers.range)).toBe(true);
});

test('the format engine switches tracks during Matroska playback', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'The optional decoder requires WebCodecs VideoFrame.');
  await setup(page, { multipleAudio: true });
  const audio = page.getByLabel('Audio track', { exact: true });
  await expect(audio).toHaveValue('0', { timeout: 30000 });
  await expect(audio.locator('option')).toHaveCount(2);
  const video = page.locator('video');
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0.2);
  const before = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await audio.selectOption('1');
  await expect(audio).toHaveValue('1');
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(before + 0.2);
});

test('DTS audio uses the lazy decoder with existing play, volume, seek and cleanup controls', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'The optional decoder requires WebCodecs VideoFrame.');
  const requests: string[] = [];
  const errors: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const createGain = AudioContext.prototype.createGain;
    const analysers: AnalyserNode[] = [];
    Object.assign(window, { formatAnalysers: analysers });
    AudioContext.prototype.createGain = function () {
      const gain = createGain.call(this);
      const connect = gain.connect.bind(gain);
      gain.connect = ((destination: AudioNode) => {
        if (destination === this.destination) {
          const analyser = this.createAnalyser();
          analyser.fftSize = 256;
          analysers.push(analyser);
          connect(analyser);
          analyser.connect(destination);
          return destination;
        }
        return connect(destination);
      }) as typeof gain.connect;
      return gain;
    };
  });
  const { calls } = await setup(page, { dts: true });
  const canvas = page.locator('.watch-canvas');
  await expect(canvas).toHaveAttribute('data-format-enhanced', 'true', { timeout: 30000 });
  expect(
    requests.some((url) => url.includes('format-codecs/avbridge/') && url.endsWith('.wasm')),
  ).toBe(true);
  if (await page.locator('video').evaluate((v: HTMLVideoElement) => v.paused))
    await page.getByRole('button', { name: 'Play', exact: true }).first().click();
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime), {
      timeout: 15000,
    })
    .toBeGreaterThan(0.5);
  const audioEnergy = () =>
    page.evaluate(() => {
      const analysers = (window as unknown as { formatAnalysers: AnalyserNode[] }).formatAnalysers;
      return Math.max(
        0,
        ...analysers
          .filter((a) => a.context.state === 'running')
          .map((analyser) => {
            const samples = new Float32Array(analyser.fftSize);
            analyser.getFloatTimeDomainData(samples);
            return Math.max(...samples.map(Math.abs));
          }),
      );
    });
  await expect.poll(audioEnergy).toBeGreaterThan(0.001);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.paused))
    .toBe(true);
  await page.locator('video').evaluate((v: HTMLVideoElement) => {
    v.volume = 0.25;
    v.muted = false;
    v.currentTime = 6;
  });
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThanOrEqual(5.8);
  await page.getByRole('button', { name: 'Play', exact: true }).first().click();
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(6.5);
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(page.locator('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Watch video', exact: true }).click();
  await expect(page.locator('.watch-canvas')).toHaveAttribute('data-format-enhanced', 'true');
  await page.getByRole('button', { name: /^Resume from/ }).click();
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime), {
      timeout: 15000,
    })
    .toBeGreaterThan(7);
  await expect.poll(audioEnergy).toBeGreaterThan(0.001);
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(page.locator('dialog')).toHaveCount(0);
  const count = requests.filter((url) => url.includes('/v1/media/')).length;
  await page.waitForTimeout(500);
  expect(requests.filter((url) => url.includes('/v1/media/')).length).toBe(count);
  expect(
    calls
      .filter((c) => c.method === 'GET' && c.url.includes('/media/'))
      .every((c) => c.headers.cookie?.includes('drift_media=fixture-session')),
  ).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as { formatAnalysers: AnalyserNode[] }).formatAnalysers.every(
          (a) => a.context.state === 'closed',
        ),
      ),
    )
    .toBe(true);
  expect(errors).toEqual([]);
});

test('DTS audio plays via companion Web Audio decoder without VideoFrame or secure context', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium');
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    Object.defineProperty(window, 'VideoFrame', { value: undefined, configurable: true });
    const createGain = AudioContext.prototype.createGain;
    const analysers: AnalyserNode[] = [];
    Object.assign(window, { companionAnalysers: analysers });
    AudioContext.prototype.createGain = function () {
      const gain = createGain.call(this);
      const connect = gain.connect.bind(gain);
      gain.connect = ((destination: AudioNode) => {
        if (destination === this.destination) {
          const analyser = this.createAnalyser();
          analyser.fftSize = 256;
          analysers.push(analyser);
          connect(analyser);
          analyser.connect(destination);
          return destination;
        }
        return connect(destination);
      }) as typeof gain.connect;
      return gain;
    };
  });
  await setup(page, { dts: true });
  const canvas = page.locator('.watch-canvas');
  await expect(canvas).toHaveAttribute('data-audio-enhanced', 'true', { timeout: 30000 });
  await expect(page.locator('.watch-heading')).not.toContainText(
    'This browser can’t play the audio',
  );
  if (await page.locator('video').evaluate((v: HTMLVideoElement) => v.paused))
    await page.getByRole('button', { name: 'Play', exact: true }).first().click();
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime), {
      timeout: 15000,
    })
    .toBeGreaterThan(0.5);
  const audioEnergy = () =>
    page.evaluate(() => {
      const analysers = (window as unknown as { companionAnalysers: AnalyserNode[] })
        .companionAnalysers;
      return Math.max(
        0,
        ...analysers
          .filter((a) => a.context.state === 'running')
          .map((analyser) => {
            const samples = new Float32Array(analyser.fftSize);
            analyser.getFloatTimeDomainData(samples);
            return Math.max(...samples.map(Math.abs));
          }),
      );
    });
  await expect.poll(audioEnergy, { timeout: 15000 }).toBeGreaterThan(0.001);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.paused))
    .toBe(true);
  await page.locator('video').evaluate((v: HTMLVideoElement) => {
    v.currentTime = 4;
  });
  await page.getByRole('button', { name: 'Play', exact: true }).first().click();
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(4.5);
  await expect.poll(audioEnergy, { timeout: 15000 }).toBeGreaterThan(0.001);
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as { companionAnalysers: AnalyserNode[] }).companionAnalysers.every(
          (a) => a.context.state === 'closed',
        ),
      ),
    )
    .toBe(true);
  expect(errors).toEqual([]);
});

test('companion audio decoder switches tracks without VideoFrame or secure context', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium');
  await page.addInitScript(() => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    Object.defineProperty(window, 'VideoFrame', { value: undefined, configurable: true });
  });
  await setup(page, { multipleAudio: true });
  const canvas = page.locator('.watch-canvas');
  await expect(canvas).toHaveAttribute('data-audio-enhanced', 'true', { timeout: 30000 });
  const audio = page.getByLabel('Audio track', { exact: true });
  await expect(audio).toHaveValue('0');
  await expect(audio.locator('option')).toHaveCount(2);
  await audio.selectOption('1');
  await expect(audio).toHaveValue('1', { timeout: 15000 });
  await expect(page.locator('.watch-subtitle-status')).toHaveCount(0);
});

test('unavailable capabilities preserve native playback without loading codecs', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium');
  await page.addInitScript(() => {
    Object.defineProperty(window, 'VideoFrame', { value: undefined });
    Object.defineProperty(window, 'AudioContext', { value: undefined });
    Object.defineProperty(window, 'webkitAudioContext', { value: undefined });
  });
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await setup(page, { dts: true });
  await expect(page.locator('.watch-heading')).toContainText('This browser can’t play the audio');
  await expect(page.locator('video')).toBeVisible();
  expect(
    requests.some((url) => /format-engine|audio-engine|format-codecs|avbridge|\.wasm/.test(url)),
  ).toBe(false);
});

test('missing optional codec assets fail clearly without repeated native reconnects', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium');
  await page.route('**/format-codecs/**', (route) => route.fulfill({ status: 404, body: '' }));
  const { calls } = await setup(page, { dts: true });
  await expect(page.getByRole('alert')).toContainText('This video format could not be played', {
    timeout: 15000,
  });
  expect(
    calls.filter((call) => call.method === 'POST' && call.url.includes('/play/')),
  ).toHaveLength(1);
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(page.locator('dialog')).toHaveCount(0);
});

test('closing during codec loading never starts a decoder against a detached player', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium');
  let requested!: () => void;
  const started = new Promise<void>((resolve) => {
    requested = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/format-codecs/**/*.wasm', async (route) => {
    requested();
    await gate;
    await route.continue().catch(() => {});
  });
  const { calls } = await setup(page, { dts: true });
  await started;
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  const count = calls.length;
  release();
  await expect(page.locator('dialog')).toHaveCount(0);
  await page.waitForTimeout(1000);
  expect(calls.length).toBe(count);
  await expect(page.locator('.watch-canvas canvas')).toHaveCount(0);
});

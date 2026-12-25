import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { clip, dropdown, expect, pick, shows, test } from './fixtures';

const card = (page: Page, n: number) => page.getByRole('link', { name: `clip number ${n}`, exact: true });
const video = (page: Page) => page.evaluate(() => {
    const v = document.querySelector('video')!;
    return { time: v.currentTime, paused: v.paused, muted: v.muted, rate: v.playbackRate };
});
const playing = (page: Page, from = 0.4) =>
    page.waitForFunction((t) => { const v = document.querySelector('video'); return !!v && !v.paused && v.currentTime > t; }, from);

test('signed out', async ({ page }) => {
    await page.addInitScript(() => { if (origin !== 'null') localStorage.clear(); });
    await page.goto('/');
    const button = page.getByRole('button', { name: 'Continue with Google' });
    await expect(button).toBeVisible();
    expect((await button.boundingBox())!.height).toBeLessThan(56); // icon beside the label
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('search, folders and sorting', async ({ page }) => {
    await page.goto('/');
    const count = page.getByRole('main').getByRole('status');
    await expect(count).toHaveText('70 clips');

    await page.getByLabel('Search clips').fill('number 12');
    await expect(count).toHaveText('1 clip');
    await page.getByLabel('Search clips').fill('zzz');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(count).toHaveText('70 clips');
    await expect(page.getByLabel('Search clips')).toBeFocused();

    // A folder includes its subfolders.
    await pick(page, 'Folder', 'Minecraft');
    await expect(count).toHaveText('28 clips');
    await pick(page, 'Folder', 'Minecraft / uncompressed');
    await expect(count).toHaveText('14 clips');
});

test('uploader names, filter and correction', async ({ page, backend }) => {
    backend.people = [{ name: 'Ada', hidden: false }, { name: 'Bo', hidden: false }, { name: 'Cy', hidden: true }];
    const uploader = ['Ada', 'Bo', null];
    backend.clips = backend.clips.map((c, n) => ({ ...c, uploader: n === 5 ? 'Cy' : uploader[n % 3] }));
    await page.goto('/');
    const count = page.getByRole('main').getByRole('status');
    const item = (n: number) => page.getByRole('listitem').filter({ has: card(page, n) });
    await expect(item(1)).toContainText('uploaded by Bo');
    await expect(item(2)).not.toContainText('uploaded by');

    // Hidden from the filter, but still on the clip.
    await expect(item(5)).toContainText('uploaded by Cy');
    await dropdown(page, 'Uploaded by').click();
    await expect(page.getByRole('option')).toHaveText(['Everyone', 'Ada', 'Bo']);
    await page.keyboard.press('Escape');

    await pick(page, 'Uploaded by', 'Ada');
    await expect(count).toHaveText('24 clips');
    await pick(page, 'Folder', 'Subnautica');
    await expect(count).toHaveText('5 clips');
    await page.getByLabel('Search clips').fill('zzz');
    await expect(page.getByText('Nothing in Subnautica from Ada matches “zzz”.')).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await shows(dropdown(page, 'Uploaded by'), 'Everyone');

    // Fix one, and find it changed back in the library.
    await card(page, 3).click();
    const main = page.getByRole('main');
    await shows(dropdown(main, 'Uploaded by'), 'Ada');
    await pick(main, 'Uploaded by', 'Bo');
    await expect.poll(() => backend.assigned).toEqual([{ path: 'RV There Yet?/clip number 3.mp4', uploader: 'Bo' }]);
    await pick(main, 'Uploaded by', 'Cy');
    await expect.poll(() => backend.assigned.at(-1)!.uploader).toBe('Cy');
    await pick(main, 'Uploaded by', 'Not set');
    await expect.poll(() => backend.assigned.at(-1)!.uploader).toBeNull();

    backend.assignFailures = 1;
    await pick(main, 'Uploaded by', 'Ada');
    await expect(page.getByRole('alert')).toHaveText("That couldn't be saved. Try again.");
    await shows(dropdown(main, 'Uploaded by'), 'Not set');
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.goBack();
    await expect(item(3)).not.toContainText('uploaded by');
});

test('nothing about uploaders shows until people are set up', async ({ page }) => {
    await page.goto('/');
    await expect(card(page, 1)).toBeVisible();
    await expect(dropdown(page, 'Uploaded by')).toHaveCount(0);
    await card(page, 1).click();
    await expect(page.getByRole('heading', { level: 1, name: 'clip number 1' })).toBeVisible();
    await expect(page.getByText('Uploaded by')).toHaveCount(0);
});

test('coming back keeps filters, focus and scroll position', async ({ page }) => {
    await page.goto('/');
    await pick(page, 'Sort by', 'Name');
    await expect(page.getByRole('region', { name: 'All clips' })).toBeVisible(); // re-sorted
    const link = card(page, 40);
    await link.scrollIntoViewIfNeeded();
    const top = () => link.evaluate((e) => e.getBoundingClientRect().top);
    const before = await top();
    await link.click();
    await expect(page.getByRole('heading', { level: 1, name: 'clip number 40' })).toBeVisible();
    expect(await page.evaluate(() => scrollY)).toBe(0);

    await page.goBack();
    await expect(link).toBeFocused();
    await shows(dropdown(page, 'Sort by'), 'Name');
    expect(Math.abs(await top() - before)).toBeLessThan(4);
});

test('show more moves focus to the first new clip', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Show more clips' }).click();
    await expect(card(page, 60)).toBeFocused();
});

test('player controls and keys', async ({ page }) => {
    await page.goto('/');
    await card(page, 3).click();
    await playing(page);

    await page.keyboard.press('Space');
    expect((await video(page)).paused).toBe(true);
    await page.keyboard.press('l');
    expect((await video(page)).time).toBeGreaterThan(10);
    await page.keyboard.press('ArrowLeft');
    expect((await video(page)).time).toBeLessThan(8);
    await page.keyboard.press('m');
    expect((await video(page)).muted).toBe(true);
    await pick(page, 'Speed', '2×');
    expect((await video(page)).rate).toBe(2);

    // The open list has the keyboard to itself.
    await page.keyboard.press('Enter');
    await page.keyboard.press('m');
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    expect(await video(page)).toMatchObject({ rate: 0.25, muted: true, paused: true });
    await expect(dropdown(page, 'Speed')).toBeFocused();
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await playing(page);
});

test('reports what was watched, not what was skipped', async ({ page, backend }) => {
    await page.goto('/');
    await card(page, 7).click();
    await playing(page, 1.5);
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 37; });
    await playing(page, 37.3);
    await page.getByRole('button', { name: 'Pause' }).click();
    await expect.poll(() => backend.plays.length).toBe(1);

    const [play] = backend.plays;
    expect(play).toMatchObject({ clip_id: clip(7).id, folder: 'Minecraft/uncompressed', device: test.info().project.name });
    expect(play.watched).toBeGreaterThan(1.4);
    expect(play.watched).toBeLessThan(6);
    expect(play.furthest).toBeGreaterThan(37);
    expect(play.duration).toBeCloseTo(40, 0);

    // The same viewing continues under the same ID, and leaving the page sends the rest.
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await playing(page, 38.5);
    await page.goBack();
    await expect.poll(() => backend.plays.length).toBeGreaterThan(1);
    expect(backend.plays.at(-1)!.play_id).toBe(play.play_id);
    expect(backend.plays.at(-1)!.watched).toBeGreaterThan(play.watched);
});

test('recovers when a link has stopped working', async ({ page, backend }) => {
    backend.videoFailures = 1;
    await page.goto('/');
    await card(page, 2).click();
    await playing(page);
    expect(backend.libraryRequests).toBe(2);
    await expect(page.getByRole('alert')).toBeHidden();
});

test('keeps trying through a dropped connection, and carries on from the same spot', async ({ page, backend }) => {
    await page.goto('/');
    await card(page, 2).click();
    await playing(page, 1);
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 20; });
    await playing(page, 20.3);
    backend.videoFailures = 2;
    backend.libraryStatus = 502;
    await page.evaluate(() => {
        const v = document.querySelector('video')!;
        Object.defineProperty(v, 'error', { configurable: true, value: { code: 2, message: 'dropped' } });
        v.dispatchEvent(new Event('error'));
        delete (v as { error?: unknown }).error;
    });
    await expect(page.getByText('Trying again…')).toBeVisible();
    await playing(page, 20);
    await expect(page.getByText('Trying again…')).toBeHidden();
    await expect(page.getByRole('alert')).toBeHidden();
});

test("says so when a clip can't play", async ({ page, backend }) => {
    backend.videoFailures = Infinity;
    await page.goto('/');
    await card(page, 2).click();
    await expect(page.getByRole('alert')).toHaveText(/couldn't play/, { timeout: 20_000 });
    await expect.poll(() => backend.sentry.filter((e) => e.includes("Clip didn't play") && e.includes('clip number 2.mp4')).length).toBe(1);

    backend.videoFailures = 0;
    await page.getByRole('button', { name: 'Try again' }).click();
    await playing(page);
    await expect(page.getByRole('alert')).toBeHidden();
});

test('a thumbnail that fails is asked for again', async ({ page, backend }) => {
    backend.clips = [clip(0)];
    backend.thumbnailFailures = 1;
    await page.goto('/');
    await expect(card(page, 0)).toBeVisible();
    await expect.poll(() => page.locator('li img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    expect(backend.thumbnailFailures).toBeLessThan(0);
});

test('full screen turns sideways', async ({ page }) => {
    await page.addInitScript(() => {
        const locks: string[] = [];
        Object.assign(window, { locks });
        ScreenOrientation.prototype.lock = async (to: string) => { locks.push(`${to}, full screen: ${!!document.fullscreenElement}`); };
    });
    await page.goto('/');
    await card(page, 2).click();
    await playing(page);
    await page.getByRole('button', { name: 'Full screen' }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { locks: string[] }).locks)).toEqual(['landscape, full screen: true']);
});

test('stalls and dropped frames reach Sentry', async ({ page, backend }) => {
    await page.goto('/');
    await card(page, 3).click();
    await playing(page, 0.5);
    await page.evaluate(async () => {
        const v = document.querySelector('video')!;
        v.dispatchEvent(new Event('waiting'));
        await new Promise((resolve) => setTimeout(resolve, 400));
        v.dispatchEvent(new Event('playing'));
    });
    await page.goBack();
    const sent = (name: string) => backend.sentry.find((e) => e.includes(name)) ?? '';
    await expect.poll(() => sent('Clip stalled'), { timeout: 15_000 }).toMatch(/"video\.loaded_ahead"/);
    await expect.poll(() => sent('Play clip'), { timeout: 15_000 }).toMatch(/"video\.frames_dropped"/);
    expect(sent('Play clip')).toMatch(/"clip\.stalls":\{"value":1,/);
});

test('home server offline, then back', async ({ page, backend }) => {
    backend.libraryStatus = 502;
    await page.goto('/');
    await expect(page.getByRole('heading', { name: "The home server can't be reached" })).toBeVisible();
    await expect.poll(() => backend.sentry.some((e) => e.includes('Failed to fetch library (HTTP 502)'))).toBe(true);
    backend.libraryStatus = 200;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(card(page, 0)).toBeVisible();
});

test('odd clips: no thumbnail, no length, recorder names, hours long', async ({ page, backend }) => {
    const modified = new Date(2024, 2, 5).getTime() / 1000;
    backend.clips = [
        clip(0, { name: 'Subnautica 2 2024.03.04 - 22.41.10.05.DVR.mkv', thumbnail_url: null, duration: null, modified }),
        clip(1, { duration: 9996, size: 3 * 2 ** 30, modified }),
    ];
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'March 2024' })).toBeVisible();
    await expect(page.getByRole('link', { name: /^Subnautica 2, Mar 4, 2024(,| at) 10:41/ })).toBeVisible();
    await expect(page.getByText('2:46:36')).toBeVisible();
});

test('load times reach Sentry', async ({ page, backend }) => {
    await page.goto('/');
    await card(page, 3).click();
    await playing(page);
    await page.evaluate(() => dispatchEvent(new Event('pagehide')));
    await expect.poll(() => backend.sentry.some((e) => e.includes('Load clip')), { timeout: 15_000 }).toBe(true);
    // Without this the signature check in fixtures.ts could pass by never seeing a link.
    expect(backend.sentry.some((e) => e.includes('sig=REDACTED'))).toBe(true);
});

test('empty library and unknown clip', async ({ page, backend }) => {
    backend.clips = [];
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'No clips yet' })).toBeVisible();
    await page.goto('/#watch-nope');
    await expect(page.getByRole('heading', { name: 'Clip not found' })).toBeVisible();
});

test('downloads are links to the real file and are counted', async ({ page, backend }) => {
    await page.goto('/');
    const link = page.getByRole('link', { name: 'Download clip number 1', exact: true });
    await expect(link).toHaveAttribute('href', /\/v\/.*&dl=1$/);
    await link.evaluate((e) => { e.addEventListener('click', (event) => event.preventDefault()); (e as HTMLElement).click(); });
    await expect.poll(() => backend.plays).toMatchObject([{ clip_id: clip(1).id, downloaded: true, watched: 0 }]);
});

test('theme choice is remembered', async ({ page }) => {
    await page.goto('/');
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    const before = await theme();
    await page.getByRole('button', { name: /^Switch to/ }).click();
    await page.reload();
    expect(await theme()).not.toBe(before);
});

for (const theme of ['dark', 'light'] as const) {
    test(`accessible and nothing spills over, ${theme}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        for (const hash of ['', '#watch-0000000000000003']) {
            await page.goto('about:blank');
            await page.goto(`/${hash}`);
            await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
            await expect(page.getByText('605 GB')).toBeVisible();
            const { violations } = await new AxeBuilder({ page }).analyze();
            expect(violations.map((v) => [v.id, v.nodes.map((n) => n.html.slice(0, 120))])).toEqual([]);
            expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
        }
    });
}

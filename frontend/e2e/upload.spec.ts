import AxeBuilder from '@axe-core/playwright';
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { dropdown, expect, pick, shows, test } from './fixtures';

const VIDEO = readFileSync(new URL('./clip.webm', import.meta.url));
const video = (name: string, mimeType = 'video/mp4') => ({ name, mimeType, buffer: VIDEO });
const row = (page: Page, name: string) => page.getByRole('listitem').filter({ has: page.getByRole('heading', { name }) });

async function choose(page: Page, files: Parameters<Page['setInputFiles']>[1]) {
    await page.goto('/#upload');
    await expect(page.getByRole('button', { name: 'Choose videos' })).toBeVisible();
    await page.locator('input[type=file]').setInputFiles(files);
}

test('uploads with each clip’s own options', async ({ page, backend }) => {
    await choose(page, [video('a.mp4'), video('b.mkv', ''), { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') }]);
    await expect(page.getByRole('main').getByRole('status')).toHaveText("2 clips added. 1 file wasn't a video, so it was skipped.");

    const a = row(page, 'a.mp4');
    await shows(dropdown(a, 'Folder'), 'Subnautica (suggested)');
    await pick(a, 'Folder', 'Minecraft');
    await pick(a, 'Small copy for sharing', '50 MB, Discord Nitro Basic');
    await expect(a.getByRole('status')).toHaveText('Already under the cap, so no extra copy');
    await a.getByRole('switch', { name: 'Keep full quality too' }).uncheck();

    const b = row(page, 'b.mkv');
    await b.getByRole('switch', { name: 'Smart processing' }).uncheck();
    await expect(dropdown(b, 'Small copy for sharing')).toBeDisabled();

    await page.getByRole('button', { name: 'Upload 2 clips' }).click();
    await expect(page.getByRole('main').getByRole('status')).toHaveText(/^All uploaded/);
    await expect(a).toContainText('Uploaded to Minecraft');
    await expect(page.getByRole('link', { name: 'Go to library' })).toBeFocused();

    const sent = Object.fromEntries(backend.uploads.map((u) => [u.file.split(' ')[0], u]));
    expect(sent['a.mp4']).toEqual({
        file: `a.mp4 (${VIDEO.length} bytes)`, shouldCompress: 'true', folder: 'Minecraft', targetSizeMb: '50', keepFullQuality: 'false',
    });
    expect(sent['b.mkv']).toEqual({ file: `b.mkv (${VIDEO.length} bytes)`, shouldCompress: 'false', folder: 'Subnautica' });

    await page.getByRole('link', { name: 'Go to library' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Library' })).toBeVisible();
});

for (const start of ['/', `/#watch-${'0'.repeat(16)}`]) {
    test(`an account without the library can only upload, from ${start}`, async ({ page, backend }) => {
        backend.libraryStatus = 403;
        await page.goto(start);
        await expect(page.getByRole('heading', { level: 1, name: 'Upload' })).toBeVisible();
        await expect(page.getByRole('navigation')).toHaveCount(0);
        await expect(page).toHaveTitle('Upload · Titanic');

        await page.locator('input[type=file]').setInputFiles([video('a.mp4')]);
        await page.getByRole('button', { name: 'Upload 1 clip' }).click();
        await expect(page.getByRole('main').getByRole('status')).toHaveText('All uploaded.');
        await expect(page.getByRole('heading', { level: 1, name: 'Upload' })).toBeFocused();
        await expect(page.getByRole('link', { name: /library/i })).toHaveCount(0);
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
        expect(backend.sentry.filter((e) => e.includes('Failed to fetch library'))).toEqual([]);
    });
}

test('an account without the library never sees a trace of it while loading', async ({ page, backend }) => {
    let release!: () => void;
    const hold = () => { backend.libraryGate = new Promise((resolve) => { release = resolve; }); };
    const heading = page.getByRole('heading', { level: 1, name: 'Upload' });
    backend.libraryStatus = 403;

    hold();
    await page.goto('/');
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Loading…');
    await expect(page.getByText(/library/i)).toHaveCount(0);
    await expect(page).toHaveTitle('Titanic');
    release();
    await expect(heading).toBeVisible();

    // Remembered, so there's nothing to wait for the next time.
    hold();
    await page.reload();
    await expect(heading).toBeVisible();
    await expect(page.getByRole('navigation')).toHaveCount(0);

    // Let in later: the server's answer wins over the remembered one.
    backend.libraryStatus = 200;
    release();
    await expect(page.getByRole('heading', { level: 1, name: 'Library' })).toBeVisible();

    hold();
    await page.reload();
    await expect(page.getByRole('navigation')).toBeVisible();
    await expect(page.getByText('Loading clips')).toBeAttached();
    release();
});

test('one clip’s options can be copied to the rest', async ({ page, backend }) => {
    await choose(page, [video('a.mp4'), video('b.mp4'), video('c.mp4')]);
    const a = row(page, 'a.mp4');
    await pick(a, 'Folder', 'RV There Yet?');
    await pick(a, 'Small copy for sharing', 'Custom size');
    await a.getByLabel('Size in MB').fill('3000');
    await expect(a.getByRole('status')).toHaveText('The most is 2000 MB.');
    await expect(page.getByRole('button', { name: 'Upload 3 clips' })).toBeDisabled();
    await a.getByLabel('Size in MB').fill('8');

    await a.getByRole('button', { name: 'Use these options for every clip' }).click();
    await shows(dropdown(row(page, 'c.mp4'), 'Folder'), 'RV There Yet?');
    await page.getByRole('button', { name: 'Upload 3 clips' }).click();
    await expect.poll(() => backend.uploads.map((u) => `${u.folder} ${u.targetSizeMb}`)).toEqual(Array(3).fill('RV There Yet? 8'));
});

test('a failed upload says why and can be retried', async ({ page, backend }) => {
    backend.uploadFailures = 1;
    await choose(page, [video('a.mp4')]);
    await page.getByRole('button', { name: 'Upload 1 clip' }).click();
    const a = row(page, 'a.mp4');
    await expect(a).toContainText("Didn't upload: Invalid folder name");
    await expect.poll(() => backend.sentry.some((e) => e.includes('upload'))).toBe(true);
    await a.getByRole('button', { name: 'Try again' }).click();
    await expect(a).toContainText('Uploaded to Subnautica');
});

test('progress shows, and leaving mid-upload asks first', async ({ page, backend }) => {
    let release!: () => void;
    backend.uploadGate = new Promise((resolve) => { release = resolve; });
    await choose(page, [video('a.mp4')]);
    await page.getByRole('button', { name: 'Upload 1 clip' }).click();
    await expect(page.getByRole('progressbar', { name: 'Uploading a.mp4' })).toBeVisible();

    const leaving = () => page.evaluate(() => !dispatchEvent(new Event('beforeunload', { cancelable: true })));
    expect(await leaving()).toBe(true); // the browser asks before leaving

    // Browsing the library doesn't interrupt it.
    await page.getByRole('link', { name: 'Library', exact: true }).click();
    release();
    await page.getByRole('link', { name: 'Upload', exact: true }).click();
    await expect(row(page, 'a.mp4')).toContainText('Uploaded to Subnautica');
    expect(await leaving()).toBe(false);
});

test('pasting a video adds it', async ({ page }) => {
    await page.goto('/#upload');
    await page.getByRole('heading', { name: 'Upload' }).click();
    await page.evaluate(() => {
        const data = new DataTransfer();
        data.items.add(new File(['x'], 'pasted.mp4', { type: 'video/mp4' }));
        document.querySelector('h1')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
    });
    await expect(row(page, 'pasted.mp4')).toBeVisible();
});

test('still works without the folder list', async ({ page, backend }) => {
    backend.foldersStatus = 502;
    await choose(page, [video('a.mp4')]);
    await expect(page.getByText("Couldn't load the other folders.")).toBeVisible();
    await shows(dropdown(row(page, 'a.mp4'), 'Folder'), 'Subnautica (suggested)');
});

for (const theme of ['dark', 'light'] as const) {
    test(`upload screen is accessible, ${theme}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        await choose(page, [video('a.mp4'), video('a very long clip name that someone typed out in full because they could.mp4')]);
        await pick(row(page, 'a.mp4'), 'Small copy for sharing', '20 MB, Discord free');
        await dropdown(row(page, 'a.mp4'), 'Folder').click();
        const { violations } = await new AxeBuilder({ page }).analyze();
        expect(violations.map((v) => [v.id, v.nodes.map((n) => n.html.slice(0, 120))])).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    });
}

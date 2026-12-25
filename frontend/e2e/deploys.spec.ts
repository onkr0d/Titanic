import { expect, test } from './fixtures';

test('the page is always revalidated and only hashed files are cached', async ({ request }) => {
    for (const path of ['/', '/index.html', '/init.js', '/manifest.webmanifest']) {
        expect((await request.get(path)).headers()['cache-control'], path).toBe('no-cache');
    }
    const html = await (await request.get('/')).text();
    const script = html.match(/\/assets\/index-[\w-]+\.js/)![0];
    expect((await request.get(script)).headers()['cache-control']).toBe('public, max-age=31536000, immutable');
});

test('a tab open across a deploy reloads into the new version', async ({ page, backend }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
    // The deploy removed this tab's upload screen.
    await page.route(/\/assets\/Upload-.*\.js$/, (route) => route.fulfill({ status: 404, contentType: 'text/html', body: 'Not found' }));
    const reloaded = page.waitForEvent('load');
    await page.getByRole('link', { name: 'Upload', exact: true }).click();
    await reloaded;
    await page.unroute(/\/assets\/Upload-.*\.js$/);
    await expect(page.getByRole('button', { name: 'Choose videos' })).toBeVisible();
    backend.problems.length = 0; // the failed load is the point of this test
});

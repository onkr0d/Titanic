import { readFileSync } from 'node:fs';
import { test as base, type Locator, type Page, type Route } from '@playwright/test';
import type { PlayReport } from '../src/utils/api';
import type { ApiClip } from '../src/utils/clips';

export const API = 'https://compress.ivan.boston';
const VIDEO = readFileSync(new URL('./clip.webm', import.meta.url));
const THUMBNAIL = readFileSync(new URL('./thumb.jpg', import.meta.url));
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };

const FOLDERS = ['', 'Minecraft', 'Minecraft/uncompressed', 'RV There Yet?', 'Subnautica'];

export function clip(n: number, changes: Partial<ApiClip> = {}): ApiClip {
    const id = n.toString(16).padStart(16, '0');
    const folder = FOLDERS[n % FOLDERS.length];
    const name = `clip number ${n}.mp4`;
    return {
        id, name, folder, path: folder ? `${folder}/${name}` : name,
        size: (n + 1) * 5e7, modified: Date.now() / 1000 - n * 86400, duration: 40,
        url: `/v/${id}.mp4?exp=1&sig=abc123`, download_url: `/v/${id}.mp4?exp=1&sig=abc123&dl=1`,
        thumbnail_url: `/t/${id}.mp4?exp=1&sig=abc123`, ...changes,
    };
}

export interface Backend {
    clips: ApiClip[];
    /** Answer the library with this status instead. */
    libraryStatus: number;
    /** Hold the library's answer back until this resolves. */
    libraryGate: Promise<void> | null;
    /** Refuse this many video requests first. */
    videoFailures: number;
    /** Drop this many thumbnail requests first. */
    thumbnailFailures: number;
    libraryRequests: number;
    /** Names the library can show. */
    people: string[];
    /** Every change of uploader that was sent. */
    assigned: { path: string; uploader: string | null }[];
    /** Refuse this many of those first. */
    assignFailures: number;
    plays: PlayReport[];
    /** Each upload's form fields, with the file as its name and size. */
    uploads: Record<string, string>[];
    /** Refuse this many uploads first, with this message. */
    uploadFailures: number;
    /** Hold each upload back until this resolves, to see it in progress. */
    uploadGate: Promise<void> | null;
    foldersStatus: number;
    /** Everything sent to Sentry. */
    sentry: string[];
    /** Anything the browser refused or that threw. */
    problems: string[];
}

function fields(body: Buffer, contentType: string) {
    const boundary = contentType.split('boundary=')[1];
    const result: Record<string, string> = {};
    for (const part of body.toString('latin1').split(`--${boundary}`)) {
        const name = part.match(/name="([^"]+)"/)?.[1];
        if (!name) continue;
        const file = part.match(/filename="([^"]*)"/)?.[1];
        const value = part.slice(part.indexOf('\r\n\r\n') + 4, -2);
        result[name] = file !== undefined ? `${file} (${value.length} bytes)` : value;
    }
    return result;
}

function serveVideo(route: Route) {
    const [, from, to] = route.request().headers().range?.match(/bytes=(\d+)-(\d*)/) ?? [];
    const start = Number(from ?? 0);
    const end = to ? Number(to) : VIDEO.length - 1;
    return route.fulfill({
        status: from ? 206 : 200,
        headers: {
            'content-type': 'video/webm', 'accept-ranges': 'bytes',
            ...(from && { 'content-range': `bytes ${start}-${end}/${VIDEO.length}` }),
        },
        body: VIDEO.subarray(start, end + 1),
    });
}

async function mockBackend(page: Page, backend: Backend) {
    page.on('pageerror', (error) => backend.problems.push(error.message));
    page.on('console', (message) => {
        if (/Content Security Policy|Content-Security-Policy/.test(message.text())) backend.problems.push(message.text());
    });

    await page.addInitScript(() => {
        if (origin === 'null') return; // about:blank
        localStorage.setItem('firebase:authUser:e2e:[DEFAULT]', JSON.stringify({
            uid: 'u', email: 'me@example.com', emailVerified: true, isAnonymous: false, providerData: [],
            stsTokenManager: { refreshToken: 'r', accessToken: 'a', expirationTime: Date.now() + 36e5 },
            createdAt: '1', lastLoginAt: '1', apiKey: 'e2e', appName: '[DEFAULT]',
        }));
    });
    await page.route(/googleapis\.com|google\.com|gstatic\.com|recaptcha\.net/, (route) => {
        const { hostname, pathname } = new URL(route.request().url());
        if (hostname === 'apis.google.com') return route.abort(); // the sign-in popup, which phones load early
        const json = pathname.endsWith('accounts:lookup') ? { users: [{ localId: 'u', email: 'me@example.com' }] }
            : pathname.endsWith('exchangeDebugToken') ? { token: 'app-check', ttl: '3600s' } : null;
        return json ? route.fulfill({ json, headers: CORS }) : route.fulfill({ body: '', headers: CORS });
    });
    await page.route(/sentry\.io/, (route) => {
        backend.sentry.push(route.request().postDataBuffer()?.toString() ?? '');
        return route.fulfill({ json: {}, headers: CORS });
    });
    await page.route(`${API}/**`, async (route) => {
        const request = route.request();
        const { pathname } = new URL(request.url());
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
        if (pathname.startsWith('/v/')) {
            return backend.videoFailures-- > 0 ? route.fulfill({ status: 403 }) : serveVideo(route);
        }
        if (pathname.startsWith('/t/') && backend.thumbnailFailures-- > 0) return route.abort();
        if (pathname.startsWith('/t/')) return route.fulfill({ body: THUMBNAIL, contentType: 'image/jpeg' });
        if (pathname === '/api/uploader') {
            if (backend.assignFailures-- > 0) return route.fulfill({ status: 502, json: {}, headers: CORS });
            backend.assigned.push(request.postDataJSON());
            return route.fulfill({ status: 204, headers: CORS });
        }
        if (pathname === '/api/plays') {
            backend.plays.push(request.postDataJSON());
            return route.fulfill({ status: 204, headers: CORS });
        }
        if (pathname === '/api/upload') {
            await backend.uploadGate;
            if (backend.uploadFailures-- > 0) return route.fulfill({ status: 400, json: { error: 'Invalid folder name' }, headers: CORS });
            backend.uploads.push(fields(request.postDataBuffer()!, request.headers()['content-type']));
            return route.fulfill({ json: { message: 'ok' }, headers: CORS });
        }
        if (pathname === '/api/folders' && backend.foldersStatus !== 200) {
            return route.fulfill({ status: backend.foldersStatus, json: {}, headers: CORS });
        }
        if (pathname === '/api/library') {
            backend.libraryRequests++;
            await backend.libraryGate;
            return route.fulfill({ status: backend.libraryStatus, json: { clips: backend.clips, people: backend.people }, headers: CORS });
        }
        const json = {
            '/api/space': { total: 883 * 2 ** 30, used: 250 * 2 ** 30, free: 605 * 2 ** 30 },
            '/api/folders': { folders: FOLDERS.filter((f) => f && !f.includes('/')) },
            '/api/config': {
                default_folder: 'Subnautica',
                shareable: { audio_kbps: 128, size_margin: 0.95, min_video_kbps: 60, max_target_mb: 2000, skip_if_under: true, supports_only: true },
            },
        }[pathname];
        return route.fulfill({ status: json ? 200 : 404, json: json ?? {}, headers: CORS });
    });
}

export const test = base.extend<{ backend: Backend }>({
    backend: [async ({ page }, use) => {
        const backend: Backend = {
            clips: Array.from({ length: 70 }, (_, n) => clip(n)),
            libraryStatus: 200, libraryGate: null, videoFailures: 0, thumbnailFailures: 0, libraryRequests: 0, people: [], assigned: [], assignFailures: 0, plays: [], uploads: [], uploadFailures: 0, uploadGate: null, foldersStatus: 200, sentry: [], problems: [],
        };
        await mockBackend(page, backend);
        await use(backend);
        base.expect(backend.problems).toEqual([]);
        base.expect(backend.sentry.filter((envelope) => envelope.includes('abc123')), 'link signatures sent to Sentry').toEqual([]);
    }, { auto: true }],
});

export const dropdown = (within: Page | Locator, name: string) => within.getByRole('combobox', { name, exact: true });

export async function pick(within: Page | Locator, name: string, option: string) {
    await dropdown(within, name).click();
    await within.getByRole('option', { name: option, exact: true }).click();
}

/** The hidden options are in the dropdown's text too, so this reads only what shows. */
export const shows = (box: Locator, text: string) => base.expect(box).toHaveText(text, { useInnerText: true });

export { expect } from '@playwright/test';

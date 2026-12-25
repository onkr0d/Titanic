// Serves the production build with the headers from firebase.json, so tests run under the real security policy.
import { join, normalize } from 'node:path';
import firebase from '../firebase.json';

const root = join(import.meta.dir, '../dist-e2e');
// Only the source patterns firebase.json uses.
const matches = (source: string, path: string) =>
    source === '**' || source === path || (source.endsWith('/**') && path.startsWith(source.slice(0, -2)));

function headersFor(path: string) {
    const headers: Record<string, string> = {};
    for (const rule of firebase.hosting.headers) {
        if (matches(rule.source, path)) for (const { key, value } of rule.headers) headers[key] = value;
    }
    delete headers['Strict-Transport-Security'];
    return headers;
}

Bun.serve({
    port: 4173,
    async fetch(request) {
        const path = normalize(new URL(request.url).pathname);
        const file = Bun.file(join(root, path === '/' ? 'index.html' : path));
        // Like Firebase, a missing asset gets an HTML page, which the browser refuses to run.
        return await file.exists()
            ? new Response(file, { headers: headersFor(path) })
            : new Response('Not found', { status: 404, headers: { ...headersFor(path), 'Content-Type': 'text/html' } });
    },
});

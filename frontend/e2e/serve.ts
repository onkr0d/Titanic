// Serves the production build with the headers from firebase.json, so tests run under the real security policy.
import { join, normalize } from 'node:path';
import firebase from '../firebase.json';

const root = join(import.meta.dir, '../dist-e2e');
const headers = Object.fromEntries(firebase.hosting.headers[0].headers.map(({ key, value }) => [key, value]));
delete headers['Strict-Transport-Security'];

Bun.serve({
    port: 4173,
    async fetch(request) {
        const path = normalize(new URL(request.url).pathname);
        const file = Bun.file(join(root, path === '/' ? 'index.html' : path));
        return await file.exists() ? new Response(file, { headers }) : new Response('Not found', { status: 404, headers });
    },
});

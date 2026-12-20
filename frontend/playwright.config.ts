import { defineConfig, devices } from '@playwright/test';

const build = 'VITE_FIREBASE_API_KEY=e2e VITE_FIREBASE_APP_ID=e2e VITE_FIREBASE_PROJECT_ID=e2e VITE_SENTRY_DSN=https://e2e@o1.ingest.us.sentry.io/1 SENTRY_AUTH_TOKEN= bunx vite build --outDir dist-e2e --emptyOutDir';

export default defineConfig({
    testDir: 'e2e',
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 1 : 0,
    reporter: process.env.CI ? 'github' : 'list',
    use: { baseURL: 'http://localhost:4173', trace: 'retain-on-failure' },
    projects: [
        { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
        { name: 'phone', use: { ...devices['Pixel 7'] } },
    ],
    webServer: { command: `${build} && bun e2e/serve.ts`, url: 'http://localhost:4173', reuseExistingServer: false, timeout: 120_000 },
});

import * as Sentry from "@sentry/react";

/** Playback links carry a signature that works for hours, and spans and breadcrumbs record URLs. */
export function redactLinks<T>(value: T): T {
  if (typeof value === 'string') return value.replace(/([?&]sig=)[0-9a-f]+/g, '$1REDACTED') as T;
  if (Array.isArray(value)) return value.map(redactLinks) as T;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactLinks(v)])) as T;
  }
  return value;
}

Sentry.init({
  dsn: import.meta.env.VITE_SENTRY_DSN,
  // Send user info such as automatic IP address collection on events
  dataCollection: { userInfo: true },
  integrations: [Sentry.browserTracingIntegration()],

  // Set tracesSampleRate to 1.0 to capture 100%
  // of transactions for performance monitoring.
  // We recommend adjusting this value in production
  tracesSampleRate: 1.0,
  // Set `tracePropagationTargets` to control for which URLs distributed tracing should be enabled
  tracePropagationTargets: [
    /^\//,                               // same-origin (relative) calls
    /^https:\/\/compress\.ivan\.boston/, // prod API
    /^https?:\/\/localhost:6969/,        // dev API  
  ],
  environment: import.meta.env.PROD ? "production" : "development",
  beforeSend: redactLinks,
  beforeSendSpan: redactLinks,
  beforeBreadcrumb: redactLinks,
});

/** For failures we handle in the page. A phone losing signal isn't one worth reporting. */
export function report(error: unknown, area: 'library' | 'player' | 'plays' | 'upload', extra?: Record<string, unknown>) {
  if (!navigator.onLine) return;
  Sentry.captureException(error, { tags: { area }, extra });
}

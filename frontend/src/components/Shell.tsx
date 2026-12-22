import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cx, ThemeKey, useTheme } from 'extruded/react';
import { useLibrary } from '../hooks/use-library';
import { useRoute, type Route } from '../hooks/use-route';
import { getDiskSpace, type DiskSpaceInfo } from '../utils/api';
import { NO_FILTERS } from './library/filters';
import { Iceberg } from './library/Iceberg';
import { Library } from './library/Library';
import { Meter } from './library/ui';
import { Watch } from './library/Watch';

const Upload = lazy(() => import('./Upload'));

const NAV = [['library', 'Library'], ['upload', 'Upload']] as const;
const UPLOAD: Route = { view: 'upload' };
const gigabytes = (bytes: number) => `${Math.round(bytes / 2 ** 30)} GB`;

function Storage() {
    const [space, setSpace] = useState<DiskSpaceInfo | null>(null);
    useEffect(() => { void getDiskSpace().then(setSpace); }, []);
    if (!space) return null;
    const { free, total, used } = space;
    return (
        <div className="flex max-w-sm flex-col gap-2">
            <p className="text-sm text-neutral-400"><span className="font-semibold text-neutral-300">{gigabytes(free)}</span> free of {gigabytes(total)}</p>
            <Meter label="Storage used" value={used} max={total} valueText={`${gigabytes(used)} of ${gigabytes(total)} used`} />
        </div>
    );
}

export function Shell() {
    const library = useLibrary();
    const asked = useRoute();
    const denied = library.access === 'denied';
    const route = denied ? UPLOAD : asked;
    // Don't show a library to someone who may turn out not to have one.
    const checking = library.access === 'unknown' && !library.unreachable;
    const [theme, toggleTheme] = useTheme();
    const [filters, setFilters] = useState(NO_FILTERS);
    const [uploaderOpened, setUploaderOpened] = useState(route.view === 'upload');
    const main = useRef<HTMLElement>(null);
    const last = useRef({ key: '', id: '', top: 0 });

    const routeKey = route.view === 'watch' ? `watch-${route.id}` : route.view;
    const title = route.view === 'watch' ? library.clips?.find((c) => c.id === route.id)?.title ?? 'Watch'
        : route.view === 'upload' ? 'Upload' : 'Library';

    if (route.view === 'upload' && !uploaderOpened) setUploaderOpened(true);

    useEffect(() => { history.scrollRestoration = 'manual'; }, []);
    useEffect(() => { document.title = checking ? 'Titanic' : `${title} · Titanic`; }, [title, checking]);

    // Move focus with the view; coming back lands on the clip you left from.
    useLayoutEffect(() => {
        const prev = last.current;
        if (prev.key && prev.key !== routeKey) {
            const card = route.view === 'library' && prev.id && main.current?.querySelector<HTMLElement>(`[data-clip="${CSS.escape(prev.id)}"]`);
            scrollTo({ top: 0, behavior: 'instant' });
            if (card) {
                // skipped groups only get their real height once scrolled to, so settle in a few steps
                card.scrollIntoView({ behavior: 'instant' });
                for (let i = 0; i < 3; i++) scrollBy({ top: card.getBoundingClientRect().top - prev.top, behavior: 'instant' });
                card.focus({ preventScroll: true });
            } else [...main.current!.querySelectorAll<HTMLElement>('h1[tabindex]')].find((h) => h.offsetParent)?.focus({ preventScroll: true });
        }
        last.current = { ...prev, key: routeKey, id: route.view === 'watch' ? route.id : '' };
    }, [routeKey, route]);

    return (
        <>
            <a href="#main" onClick={(e) => { e.preventDefault(); main.current?.focus(); }}
                className="key fixed left-4 top-4 z-50 -translate-y-24 rounded-[12px] px-4 py-3 font-semibold focus:translate-y-0">
                Skip to content
            </a>
            <div className="mx-auto flex min-h-dvh max-w-[1240px] flex-col px-4 sm:px-6">
                <header className="flex items-center justify-between gap-3 py-4 sm:py-6">
                    <span className="flex items-center gap-2.5 text-lg font-bold tracking-tight"><Iceberg size={32} /><span className="max-sm:sr-only">Titanic</span></span>
                    {!denied && !checking && <nav aria-label="Main">
                        <ul className="well flex gap-1 rounded-[14px] p-1">
                            {NAV.map(([id, label]) => {
                                const here = id === (route.view === 'upload' ? 'upload' : 'library');
                                return (
                                    <li key={id}>
                                        <a href={`#${id}`} aria-current={here ? (routeKey === id ? 'page' : 'true') : undefined}
                                            className={cx('flex min-h-11 items-center rounded-[10px] px-4 text-sm font-semibold transition-shadow sm:px-5', here ? 'key current text-accent' : 'text-neutral-500')}>
                                            {label}
                                        </a>
                                    </li>
                                );
                            })}
                        </ul>
                    </nav>}
                    <ThemeKey theme={theme} onToggle={toggleTheme} size={44} />
                </header>

                <main id="main" ref={main} tabIndex={-1} className="flex-1 pb-12 pt-2 outline-none"
                    onClickCapture={(e) => {
                        const card = (e.target as Element).closest('[data-clip]');
                        if (card) last.current.top = card.getBoundingClientRect().top;
                    }}>
                    {checking && route.view !== 'upload' && <p role="status" className="text-neutral-400">Loading…</p>}
                    {!checking && route.view === 'library' && <Library library={library} filters={filters} onFilters={setFilters} />}
                    {!checking && route.view === 'watch' && <Watch library={library} id={route.id} />}
                    {/* hidden rather than removed, so uploads keep their progress while you browse */}
                    {uploaderOpened && (
                        <div hidden={route.view !== 'upload'}>
                            <Suspense fallback={<p role="status" className="text-neutral-400">Loading…</p>}><Upload hasLibrary={!denied} /></Suspense>
                        </div>
                    )}
                </main>

                <footer className="border-t border-(--rule) py-6"><Storage /></footer>
            </div>
        </>
    );
}

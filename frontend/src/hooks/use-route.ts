import { useSyncExternalStore } from 'react';

export type Route = { view: 'library' } | { view: 'upload' } | { view: 'watch'; id: string };

const subscribe = (onChange: () => void) => {
    addEventListener('hashchange', onChange);
    return () => removeEventListener('hashchange', onChange);
};

export function useRoute(): Route {
    const hash = useSyncExternalStore(subscribe, () => location.hash.slice(1));
    if (hash === 'upload') return { view: 'upload' };
    if (hash.startsWith('watch-')) return { view: 'watch', id: hash.slice(6) };
    return { view: 'library' };
}

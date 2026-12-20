import { useCallback, useEffect, useRef, useState } from 'react';
import { report } from '../sentry';
import { getLibrary } from '../utils/api';
import type { Clip } from '../utils/clips';

/** Playback links last 12 hours, and new clips appear while the tab sits open. */
const STALE_AFTER = 30 * 60_000;
const RETRY_AFTER = 30_000;

export interface LibraryState {
    clips: Clip[] | null;
    /** The last request failed; `clips` may still hold an earlier answer. */
    unreachable: boolean;
    refresh: () => Promise<Clip[] | null>;
}

export function useLibrary(): LibraryState {
    const [clips, setClips] = useState<Clip[] | null>(null);
    const [unreachable, setUnreachable] = useState(false);
    const fetchedAt = useRef(0);
    const pending = useRef<Promise<Clip[] | null>>(null);

    const refresh = useCallback(() => {
        pending.current ??= getLibrary().then((fresh) => {
            fetchedAt.current = Date.now();
            setClips(fresh);
            setUnreachable(false);
            return fresh;
        }).catch((error) => {
            report(error, 'library');
            setUnreachable(true);
            return null;
        }).finally(() => { pending.current = null; });
        return pending.current;
    }, []);

    useEffect(() => {
        void refresh();
        const onVisible = () => {
            if (!document.hidden && Date.now() - fetchedAt.current > STALE_AFTER) void refresh();
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
    }, [refresh]);

    useEffect(() => {
        if (!unreachable) return;
        const timer = setInterval(() => { if (!document.hidden) void refresh(); }, RETRY_AFTER);
        return () => clearInterval(timer);
    }, [unreachable, refresh]);

    return { clips, unreachable, refresh };
}

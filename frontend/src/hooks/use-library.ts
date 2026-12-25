import { useCallback, useEffect, useRef, useState } from 'react';
import { auth } from '../firebase';
import { report } from '../sentry';
import { getLibrary, setUploader } from '../utils/api';
import type { Clip } from '../utils/clips';

/** Playback links last 12 hours, and new clips appear while the tab sits open. */
const STALE_AFTER = 30 * 60_000;
const RETRY_AFTER = 30_000;

/** Unknown until the server first answers for this account in this browser. */
type Access = 'unknown' | 'allowed' | 'denied';

// Only decides what to draw first; the server checks every request.
const accessKey = () => `library-access:${auth.currentUser?.uid}`;
const rememberedAccess = (): Access => {
    try {
        const saved = localStorage.getItem(accessKey());
        return saved === 'allowed' || saved === 'denied' ? saved : 'unknown';
    } catch { return 'unknown'; }
};
const rememberAccess = (access: Access) => {
    try { localStorage.setItem(accessKey(), access); } catch { /* storage is blocked */ }
};

export interface LibraryState {
    clips: Clip[] | null;
    /** Everyone whose name can be shown. */
    people: string[];
    /** The last request failed; `clips` may still hold an earlier answer. */
    unreachable: boolean;
    /** A denied account can only upload. */
    access: Access;
    refresh: () => Promise<Clip[] | null>;
    /** Shows at once, and goes back if it can't be saved. */
    assign: (clip: Clip, uploader: string | null) => Promise<void>;
}

export function useLibrary(): LibraryState {
    const [clips, setClips] = useState<Clip[] | null>(null);
    const [people, setPeople] = useState<string[]>([]);
    const [unreachable, setUnreachable] = useState(false);
    const [access, setAccess] = useState(rememberedAccess);
    const fetchedAt = useRef(0);
    const pending = useRef<Promise<Clip[] | null>>(null);

    const refresh = useCallback(() => {
        pending.current ??= getLibrary().then((fresh) => {
            fetchedAt.current = Date.now();
            setClips(fresh?.clips ?? null);
            setPeople(fresh?.people ?? []);
            const answer = fresh ? 'allowed' : 'denied';
            setAccess(answer);
            rememberAccess(answer);
            setUnreachable(false);
            return fresh?.clips ?? null;
        }).catch((error) => {
            report(error, 'library');
            setUnreachable(true);
            return null;
        }).finally(() => { pending.current = null; });
        return pending.current;
    }, []);

    const assign = useCallback(async (clip: Clip, uploader: string | null) => {
        const show = (name: string | null) =>
            setClips((all) => all && all.map((c) => (c.id === clip.id ? { ...c, uploader: name } : c)));
        show(uploader);
        try {
            await setUploader(clip, uploader);
        } catch (error) {
            show(clip.uploader);
            report(error, 'library');
            throw error;
        }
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

    return { clips, people, unreachable, access, refresh, assign };
}

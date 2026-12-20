import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import * as Sentry from '@sentry/react';
import { Cast, Maximize, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { cx, Key, Panel, Select, Slider } from 'extruded/react';
import { report } from '../../sentry';
import { clock, spoken, type Clip } from '../../utils/clips';
import { Viewing } from '../../utils/plays';
import { SELECT } from './classes';

const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
const REPORT_EVERY = 30_000;
type IOSVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

/** `clip` must not change for a mounted player; key it by the clip's ID. */
export function Player({ clip, refresh }: { clip: Clip; refresh: () => Promise<Clip[] | null> }) {
    const video = useRef<HTMLVideoElement>(null);
    const region = useRef<HTMLDivElement>(null);
    const viewing = useRef<Viewing>(null);
    const retriedAt = useRef<number>(null);
    // Kept from the first render: the library refreshes its links, and a new one would restart the video.
    const [src, setSrc] = useState(clip.src);
    const [playing, setPlaying] = useState(false);
    const [now, setNow] = useState(0);
    const [length, setLength] = useState(clip.duration ?? NaN);
    const [volume, setVolume] = useState(1);
    const [muted, setMuted] = useState(false);
    const [speed, setSpeed] = useState(1);
    const [canCast, setCanCast] = useState(false);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        const v = video.current!;
        region.current?.focus({ preventScroll: true });
        v.play().catch(() => { /* the browser may want a tap first */ });
        // fullscreen shows the browser's own controls
        const onFullscreen = () => { v.controls = document.fullscreenElement === v; };
        document.addEventListener('fullscreenchange', onFullscreen);
        v.remote?.watchAvailability(setCanCast).catch(() => { /* casting isn't supported here */ });
        return () => {
            document.removeEventListener('fullscreenchange', onFullscreen);
            v.remote?.cancelWatchAvailability().catch(() => { /* nothing was being watched */ });
        };
    }, []);

    useEffect(() => {
        const v = video.current!;
        const current = viewing.current ??= new Viewing(clip);
        const flush = () => current.flush(v);
        const onHide = () => { if (document.hidden) flush(); };
        const timer = setInterval(flush, REPORT_EVERY);
        document.addEventListener('visibilitychange', onHide);
        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', onHide);
            flush();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- one viewing per mounted player
    }, []);

    // How long people wait for the first frame, whether it came from the VPS or the Umbrel.
    useEffect(() => {
        const v = video.current!;
        const span = Sentry.startInactiveSpan({
            name: 'Load clip', op: 'media.load', forceTransaction: true,
            attributes: { 'clip.id': clip.id, 'clip.bytes': clip.size },
        });
        const end = () => span.end();
        v.addEventListener('loadeddata', end, { once: true });
        return () => v.removeEventListener('loadeddata', end);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- measured once, when the player opens
    }, []);

    const onError = async () => {
        const v = video.current;
        const error = v?.error;
        if (!v || !error) return;
        if (retriedAt.current === null) {
            // An expired link or a dropped connection both recover with a fresh one.
            retriedAt.current = v.currentTime;
            const fresh = (await refresh())?.find((c) => c.id === clip.id);
            if (fresh && video.current) {
                if (fresh.src === src) video.current.load(); else setSrc(fresh.src);
                return;
            }
        }
        setFailed(true);
        report(new Error(`Clip didn't play (media error ${error.code})`), 'player', {
            clip: clip.name, folder: clip.folder, position: retriedAt.current, message: error.message,
        });
    };

    const onLoadedMetadata = () => {
        const v = video.current!;
        setLength(v.duration);
        v.playbackRate = speed;
        if (retriedAt.current !== null) {
            v.currentTime = retriedAt.current;
            v.play().catch(() => { /* the play button is right there */ });
        }
    };

    const toggle = () => { const v = video.current!; if (v.paused) v.play().catch(() => { /* onError handles it */ }); else v.pause(); };
    const seek = (t: number) => { const v = video.current!; v.currentTime = Math.min(v.duration || 0, Math.max(0, t)); setNow(v.currentTime); };
    const skip = (s: number) => seek(video.current!.currentTime + s);
    const mute = () => { const v = video.current!; v.muted = !v.muted; };
    const fullscreen = () => {
        const v = video.current as IOSVideo;
        if (v.requestFullscreen) v.requestFullscreen().catch(() => { /* not allowed here */ }); else v.webkitEnterFullscreen?.();
    };

    // Only while focus is in the player, so letters never clash with a screen reader or the search box.
    const onKeyDown = (e: KeyboardEvent) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const el = e.target as HTMLElement;
        if (el.tagName === 'SELECT') return;
        if (e.key === ' ' && el.tagName === 'BUTTON') return;
        const isVolume = el.dataset.volume !== undefined;
        const run: Record<string, () => void> = {
            ' ': toggle, k: toggle, j: () => skip(-10), l: () => skip(10), m: mute, f: fullscreen,
            ...(!isVolume && { ArrowLeft: () => skip(-5), ArrowRight: () => skip(5) }),
        };
        const action = run[e.key.length === 1 ? e.key.toLowerCase() : e.key];
        if (action) { e.preventDefault(); action(); }
    };

    return (
        <Panel className="p-2 sm:p-3">
            <div ref={region} role="group" tabIndex={-1} aria-label={`Player, ${clip.title}`} onKeyDown={onKeyDown}
                className="rounded-[12px] outline-none focus-visible:outline-2">
                {/* the Play button below is the accessible control; tapping the picture is a shortcut */}
                <video
                    ref={video} src={src} poster={clip.poster ?? undefined} playsInline preload="metadata" tabIndex={-1}
                    aria-label={clip.title} onClick={toggle} onDoubleClick={fullscreen}
                    onPlay={() => setPlaying(true)}
                    onPause={(e) => { setPlaying(false); viewing.current?.flush(e.currentTarget); }}
                    onTimeUpdate={(e) => { setNow(e.currentTarget.currentTime); viewing.current?.tick(e.currentTarget); }}
                    onLoadedMetadata={onLoadedMetadata}
                    onVolumeChange={(e) => { setMuted(e.currentTarget.muted); setVolume(e.currentTarget.volume); }}
                    onError={onError}
                    className="aspect-video max-h-[70svh] w-full cursor-pointer rounded-[12px] bg-black object-contain"
                />
                {failed && <p role="alert" className="px-2 pt-3 text-reject">This clip couldn't play here. Try downloading it instead.</p>}

                <div className="flex items-center gap-3 px-1 pt-3 sm:px-2">
                    <span className="num min-w-10 text-sm text-neutral-300">{clock(now)}</span>
                    <Slider
                        min={0} max={length} step={0.1} value={now} onChange={(e) => seek(+e.target.value)}
                        aria-label="Position" aria-valuetext={`${spoken(now)} of ${spoken(length)}`}
                        className="h-11 min-w-0 flex-1"
                    />
                    <span className="num min-w-10 text-right text-sm text-neutral-500">{clock(length)}</span>
                </div>

                {/* two rows on phones: one row has no space left once the TV button shows up */}
                <div className="flex flex-col gap-3 px-1 pb-1 pt-1 sm:flex-row sm:items-center sm:justify-between sm:px-2">
                    <div className="flex items-center justify-center gap-4 sm:gap-3">
                        <Key size={44} onClick={() => skip(-10)} aria-label="Back 10 seconds"><span aria-hidden className="text-sm">−10</span></Key>
                        <Key size={52} tone="accent" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>
                            {playing ? <Pause size={22} fill="currentColor" aria-hidden /> : <Play size={22} fill="currentColor" aria-hidden />}
                        </Key>
                        <Key size={44} onClick={() => skip(10)} aria-label="Forward 10 seconds"><span aria-hidden className="text-sm">+10</span></Key>
                    </div>
                    <div className="flex items-center gap-3">
                        {/* phones have volume buttons */}
                        <div className="hidden items-center gap-3 sm:flex">
                            <Key size={44} onClick={mute} aria-label={muted ? 'Unmute' : 'Mute'}>
                                {muted ? <VolumeX size={18} aria-hidden /> : <Volume2 size={18} aria-hidden />}
                            </Key>
                            <Slider
                                min={0} max={1} step={0.05} value={muted ? 0 : volume} data-volume
                                aria-label="Volume" aria-valuetext={`${Math.round((muted ? 0 : volume) * 100)}%`}
                                onChange={(e) => { const v = video.current!; v.volume = +e.target.value; v.muted = false; }}
                                className="h-11 w-20"
                            />
                        </div>
                        <Select aria-label="Speed" className={cx(SELECT, 'max-sm:mr-auto')} value={speed}
                            onChange={(e) => { const s = +e.target.value; setSpeed(s); video.current!.playbackRate = s; }}>
                            {SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}
                        </Select>
                        {canCast && (
                            <Key size={44} onClick={() => video.current!.remote.prompt().catch(() => { /* closed without picking a TV */ })} aria-label="Play on TV"><Cast size={18} aria-hidden /></Key>
                        )}
                        <Key size={44} onClick={fullscreen} aria-label="Full screen"><Maximize size={18} aria-hidden /></Key>
                    </div>
                </div>
            </div>
        </Panel>
    );
}

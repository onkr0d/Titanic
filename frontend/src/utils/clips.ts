/** A clip as `/api/library` returns it. */
export interface ApiClip {
    id: string;
    path: string;
    name: string;
    folder: string;
    size: number;
    modified: number;
    duration: number | null;
    url: string;
    download_url: string;
    thumbnail_url: string | null;
    /** Left out by an Umbrel app older than 1.9. */
    uploader?: string | null;
}

/** Someone who uploads clips. A hidden one isn't in the filter. */
export interface Person { name: string; hidden: boolean }

export interface Clip {
    id: string;
    name: string;
    title: string;
    folder: string;
    size: number;
    modified: Date;
    /** Seconds. Null until the file is converted to MP4. */
    duration: number | null;
    src: string;
    download: string;
    poster: string | null;
    /** Where the Umbrel keeps it. */
    path: string;
    uploader: string | null;
}

/** What the uploader calls the top of the library. */
const ROOT_FOLDER = 'Clips';

// Recorders name files by timestamp, NVIDIA's after the game: "Subnautica 2025.10.12 - 22.41.10.05.DVR"
const RECORDED = /^(.*?)\s*(\d{4})[.-](\d\d)[.-](\d\d)(?: - | )(\d\d)[.-](\d\d)[.-](\d\d)(?:\.\d+)?(?:\.DVR)?$/;

const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, options);
const day = format({ month: 'short', day: 'numeric' });
const dayAndYear = format({ month: 'short', day: 'numeric', year: 'numeric' });
const dayAndTime = format({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const dayYearAndTime = format({ month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const month = format({ month: 'long' });
const monthAndYear = format({ month: 'long', year: 'numeric' });
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

const isThisYear = (date: Date, now: Date) => date.getFullYear() === now.getFullYear();

export function titleOf(name: string, now = new Date()) {
    const base = name.replace(/\.[^.]+$/, '');
    const match = base.match(RECORDED);
    if (!match) return base;
    const [, game, ...parts] = match;
    const [y, m, d, h, min] = parts.map(Number);
    const recorded = new Date(y, m - 1, d, h, min);
    const date = (isThisYear(recorded, now) ? dayAndTime : dayYearAndTime).format(recorded);
    return game ? `${game}, ${date}` : date;
}

export function toClip(clip: ApiClip, origin: string): Clip {
    return {
        id: clip.id,
        name: clip.name,
        title: titleOf(clip.name),
        folder: clip.folder || ROOT_FOLDER,
        size: clip.size,
        modified: new Date(clip.modified * 1000),
        duration: clip.duration,
        src: origin + clip.url,
        download: origin + clip.download_url,
        poster: clip.thumbnail_url && origin + clip.thumbnail_url,
        path: clip.path,
        uploader: clip.uploader ?? null,
    };
}

export const foldersOf = (clips: Clip[]) =>
    [...new Set(clips.map((c) => c.folder))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

/** Includes subfolders, which are listed as "Minecraft/uncompressed". */
export const isInFolder = (clip: Clip, folder: string) =>
    clip.folder === folder || clip.folder.startsWith(`${folder}/`);

const pad = (n: number) => String(n).padStart(2, '0');

function split(seconds: number) {
    const s = Math.floor(seconds);
    return { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60), s: s % 60 };
}

export function clock(seconds: number) {
    if (!Number.isFinite(seconds)) return '–:––';
    const { h, m, s } = split(seconds);
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** For screen readers, which read "1:05" as a time of day. */
export function spoken(seconds: number) {
    if (!Number.isFinite(seconds)) return 'unknown length';
    const { h, m, s } = split(seconds);
    return [h && `${h} hr`, m && `${m} min`, (s || (!h && !m)) && `${s} sec`].filter(Boolean).join(' ');
}

export function fileSize(bytes: number) {
    const mb = bytes / 2 ** 20;
    return mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`;
}

const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const daysAgo = (date: Date, now: Date) => Math.round((midnight(now) - midnight(date)) / 864e5);

export function when(date: Date, now = new Date()) {
    const days = daysAgo(date, now);
    if (days < 0 || days >= 7) return (isThisYear(date, now) ? day : dayAndYear).format(date);
    const text = relative.format(-days, 'day');
    return text[0].toUpperCase() + text.slice(1);
}

/** Expects the newest clip first. */
export function groupByDate(clips: Clip[], now = new Date()) {
    const groups = new Map<string, Clip[]>();
    for (const clip of clips) {
        const { modified } = clip;
        const thisMonth = isThisYear(modified, now) && modified.getMonth() === now.getMonth();
        const name = daysAgo(modified, now) < 7 ? 'This week'
            : thisMonth ? `Earlier in ${month.format(modified)}`
                : (isThisYear(modified, now) ? month : monthAndYear).format(modified);
        const group = groups.get(name);
        if (group) group.push(clip); else groups.set(name, [clip]);
    }
    return [...groups];
}

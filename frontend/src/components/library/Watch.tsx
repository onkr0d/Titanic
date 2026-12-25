import { useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { cx, Key, Keycap, KeyLink, Listbox } from 'extruded/react';
import type { LibraryState } from '../../hooks/use-library';
import { clock, fileSize, spoken, when, type Clip } from '../../utils/clips';
import { LINK, SELECT } from './classes';
import { Player } from './Player';
import { DownloadLink, Poster } from './ui';

const SHORTCUTS: [string[], string][] = [
    [['Space'], 'play or pause'], [['J', 'L'], 'skip 10 seconds'], [['←', '→'], 'skip 5 seconds'], [['M'], 'mute'], [['F'], 'full screen'],
];

function Uploader({ clip, library: { people, assign } }: { clip: Clip; library: LibraryState }) {
    const [failed, setFailed] = useState(false);
    if (!people.length) return null;
    return (
        <div className="mt-3">
            <div className="flex items-center gap-3 text-sm text-neutral-400">
                <span aria-hidden>Uploaded by</span>
                <Listbox label="Uploaded by" value={clip.uploader ?? ''} className={SELECT}
                    onChange={(name) => { setFailed(false); assign(clip, name || null).catch(() => setFailed(true)); }}
                    options={[{ value: '', label: 'Not set' }, ...people.map(({ name }) => ({ value: name, label: name }))]} />
            </div>
            <p role="alert" className="text-sm text-reject">{failed && "That couldn't be saved. Try again."}</p>
        </div>
    );
}

export function Watch({ library, id }: { library: LibraryState; id: string }) {
    const clips = library.clips ?? [];
    const at = clips.findIndex((c) => c.id === id);
    const clip = clips[at];
    const back = <KeyLink href="#library" className={cx(LINK, 'mb-5')}><ArrowLeft size={18} aria-hidden /> Library</KeyLink>;

    if (!clip) {
        const [title, text] = library.clips ? ['Clip not found', 'It may have been renamed or deleted.']
            : library.unreachable ? ["The home server can't be reached", 'This page keeps trying on its own.']
                : ['Loading clip…', ''];
        return (
            <>
                {back}
                <h1 tabIndex={-1} className="text-3xl font-bold outline-none">{title}</h1>
                <p className="mt-2 text-neutral-400">{text}</p>
                {library.unreachable && <Key className="mt-5 min-h-11" onClick={() => void library.refresh()}>Try again</Key>}
            </>
        );
    }

    const more = [...clips.slice(at + 1), ...clips.slice(0, at)].slice(0, 6);
    return (
        <>
            {back}
            <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_21rem]">
                <div className="min-w-0">
                    <Player key={clip.id} clip={clip} refresh={library.refresh} />
                    <div className="mt-6 flex flex-wrap items-start justify-between gap-4">
                        <div className="min-w-0 flex-1 basis-60">
                            <h1 className="text-2xl font-bold tracking-tight [overflow-wrap:anywhere] sm:text-3xl">{clip.title}</h1>
                            <p className="mt-1 text-neutral-400">{when(clip.modified)} · {clip.folder} · {fileSize(clip.size)}</p>
                            <Uploader key={clip.id} clip={clip} library={library} />
                            {!clip.name.startsWith(clip.title) && <p className="mt-1 text-sm text-neutral-500 [overflow-wrap:anywhere]">{clip.name}</p>}
                        </div>
                        <DownloadLink clip={clip} className="max-sm:w-full" />
                    </div>
                    <ul aria-label="Keyboard shortcuts" className="mt-8 hidden flex-wrap gap-x-6 gap-y-3 text-sm text-neutral-500 [@media(hover:hover)_and_(min-width:640px)]:flex">
                        {SHORTCUTS.map(([keys, what]) => (
                            <li key={what} className="flex items-center gap-2">{keys.map((k) => <Keycap key={k}>{k}</Keycap>)} {what}</li>
                        ))}
                    </ul>
                </div>

                {more.length > 0 && (
                    <section aria-labelledby="more" className="min-w-0">
                        <h2 id="more" className="mb-3 text-lg font-semibold text-neutral-300">More clips</h2>
                        <ul className="well divide-y divide-(--rule) rounded-[18px] p-2">
                            {more.map((c) => (
                                <li key={c.id}>
                                    <a href={`#watch-${c.id}`} className="flex items-center gap-3 rounded-[12px] p-2 transition-colors hover:bg-neutral-800 focus-visible:outline-offset-[-2px]">
                                        <Poster clip={c} loading="lazy" className="aspect-video h-auto w-28 shrink-0 rounded-[8px]" />
                                        <span className="min-w-0">
                                            <span className="line-clamp-2 text-sm font-semibold [overflow-wrap:anywhere]">{c.title}</span>
                                            <span className="text-[13px] text-neutral-500">
                                                {when(c.modified)}
                                                {c.duration !== null && <> · <span aria-hidden className="num">{clock(c.duration)}</span><span className="sr-only">{spoken(c.duration)}</span></>}
                                            </span>
                                        </span>
                                    </a>
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
            </div>
        </>
    );
}

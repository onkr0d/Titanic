import { useDeferredValue, useId, useLayoutEffect, useMemo, useRef } from 'react';
import { CloudOff, Play, Search, X } from 'lucide-react';
import { cx, Key, KeyLink, Listbox } from 'extruded/react';
import type { LibraryState } from '../../hooks/use-library';
import { clock, fileSize, foldersOf, groupByDate, isInFolder, spoken, when, type Clip } from '../../utils/clips';
import { LINK, SELECT } from './classes';
import { NO_FILTERS, PAGE, type Filters } from './filters';
import { Blank, DownloadLink, Poster } from './ui';

const GRID = 'grid grid-cols-2 gap-x-4 gap-y-7 sm:gap-x-6 md:grid-cols-3 xl:grid-cols-4';

function Card({ clip, featured, eager }: { clip: Clip; featured?: boolean; eager?: boolean }) {
    return (
        <li className={cx('group relative flex flex-col', featured && 'col-span-2 row-span-2 self-start')}>
            <div className="raised relative aspect-video overflow-hidden rounded-[14px]">
                <Poster clip={clip} className="h-full w-full" loading={eager ? 'eager' : 'lazy'} fetchPriority={featured ? 'high' : undefined} />
                {clip.duration !== null && (
                    <span className="num absolute bottom-2 right-2 rounded-md bg-black/80 px-1.5 py-0.5 text-xs text-white">
                        <span aria-hidden>{clock(clip.duration)}</span>
                        <span className="sr-only">{spoken(clip.duration)}</span>
                    </span>
                )}
            </div>
            <div className={cx('flex items-start gap-2 pt-3', featured && 'flex-wrap justify-between gap-4 sm:pt-5')}>
                <div className="min-w-0 flex-1">
                    <h3 className={cx('font-semibold [overflow-wrap:anywhere]', featured ? 'text-xl sm:text-2xl' : 'text-sm sm:text-base')}>
                        <a href={`#watch-${clip.id}`} data-clip={clip.id}
                            className="line-clamp-2 outline-none after:absolute after:inset-0 after:rounded-[14px] focus-visible:after:outline-2 focus-visible:after:outline-offset-4 focus-visible:after:outline-accent">
                            {clip.title}
                        </a>
                    </h3>
                    <p className="mt-0.5 text-[13px] text-neutral-500 [overflow-wrap:anywhere] sm:text-sm">
                        {when(clip.modified)}
                        <span className={featured ? '' : 'max-sm:hidden'}> · {clip.folder}</span>
                        {clip.uploader && <> · <span className="sr-only">uploaded by </span>{clip.uploader}</>}
                        <span className={featured ? '' : 'max-xl:hidden'}> · {fileSize(clip.size)}</span>
                    </p>
                </div>
                {featured ? (
                    <div className="flex gap-3">
                        {/* the title link covers the card, so this is only a visual cue */}
                        <span aria-hidden className="key inline-flex min-h-11 items-center gap-2 rounded-[12px] px-4 text-sm font-semibold text-neutral-300 group-active:pressed max-sm:hidden">
                            <Play size={16} fill="currentColor" /> Play
                        </span>
                        <DownloadLink clip={clip} className="relative" />
                    </div>
                ) : <DownloadLink clip={clip} iconOnly className="relative shrink-0" />}
            </div>
        </li>
    );
}

function Skeleton() {
    return (
        <div aria-busy="true">
            <p role="status" className="sr-only">Loading clips</p>
            <div aria-hidden className={cx(GRID, 'animate-pulse')}>
                {Array.from({ length: 9 }, (_, i) => (
                    <div key={i} className={cx(i === 0 && 'col-span-2 row-span-2')}>
                        <div className="well aspect-video rounded-[14px]" />
                        <div className="well mt-3 h-4 w-3/4 rounded-full" />
                        <div className="well mt-2 h-3 w-2/5 rounded-full" />
                    </div>
                ))}
            </div>
        </div>
    );
}

export function Library({ library, filters, onFilters }: {
    library: LibraryState; filters: Filters; onFilters: (filters: Filters) => void;
}) {
    const { people, unreachable, refresh } = library;
    const clips = useMemo(() => library.clips ?? [], [library.clips]);
    const uploaders = people.filter((p) => !p.hidden);
    const folders = useMemo(() => foldersOf(clips), [clips]);
    // typing stays responsive while a big grid catches up
    const { query: q, folder, uploader, sort, limit } = useDeferredValue(filters);
    const set = (patch: Partial<Filters>) => onFilters({ ...filters, limit: PAGE, ...patch });
    const searchId = useId();
    const search = useRef<HTMLInputElement>(null);
    const results = useRef<HTMLDivElement>(null);

    const shown = useMemo(() => {
        const text = q.trim().toLowerCase();
        const list = clips.filter((c) =>
            (!folder || isInFolder(c, folder)) && (!uploader || c.uploader === uploader) && `${c.title} ${c.name} ${c.folder}`.toLowerCase().includes(text));
        if (sort === 'longest') list.sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0));
        if (sort === 'name') list.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
        return list;
    }, [clips, q, folder, uploader, sort]);

    const grewFrom = useRef(0);
    const showMore = () => { grewFrom.current = limit; set({ limit: limit + PAGE }); };
    // the button moves down as the list grows, so put focus on the first new clip
    useLayoutEffect(() => {
        if (!grewFrom.current) return;
        results.current?.querySelectorAll<HTMLElement>('[data-clip]')[grewFrom.current]?.focus();
        grewFrom.current = 0;
    }, [limit]);

    const page = shown.slice(0, limit);
    const groups = sort === 'newest' ? groupByDate(page) : [['All clips', page] as const];
    const feature = sort === 'newest' && !q && !folder && !uploader;

    return (
        <>
            <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                <h1 tabIndex={-1} className="text-3xl font-bold tracking-tight outline-none sm:text-4xl">Library</h1>
                {library.clips && (
                    <p role="status" className="text-neutral-400">{shown.length === 1 ? '1 clip' : `${shown.length} clips`}</p>
                )}
            </div>

            {clips.length > 0 && (
                <search className="mt-5 flex flex-wrap items-center gap-3 sm:gap-4">
                    <div className="relative w-full sm:w-auto sm:flex-1">
                        <label htmlFor={searchId} className="sr-only">Search clips</label>
                        <Search size={18} aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-500" />
                        <input
                            ref={search} id={searchId} type="search" placeholder="Search clips" autoComplete="off" enterKeyHint="search"
                            value={filters.query} onChange={(e) => set({ query: e.target.value })}
                            className="well min-h-12 w-full rounded-[14px] pl-11 pr-12 text-base placeholder:text-neutral-500"
                        />
                        {filters.query && (
                            <button type="button" aria-label="Clear search"
                                onClick={() => { set({ query: '' }); search.current?.focus(); }}
                                className="absolute right-0.5 top-0.5 grid h-11 w-11 place-items-center rounded-[12px] text-neutral-400">
                                <X size={18} aria-hidden />
                            </button>
                        )}
                    </div>
                    <Listbox label="Folder" value={filters.folder} onChange={(folder) => set({ folder })}
                        className={cx(SELECT, 'min-w-0 shrink max-sm:flex-1 sm:max-w-56')}
                        options={[{ value: '', label: 'All folders' }, ...folders.map((f) => ({ value: f, label: f.replace(/\//g, ' / ') }))]} />
                    {uploaders.length > 0 && (
                        <Listbox label="Uploaded by" value={filters.uploader} onChange={(uploader) => set({ uploader })} className={SELECT}
                            options={[{ value: '', label: 'Everyone' }, ...uploaders.map(({ name }) => ({ value: name, label: name }))]} />
                    )}
                    <Listbox<Filters['sort']> label="Sort by" value={filters.sort} onChange={(sort) => set({ sort })} className={SELECT}
                        options={[{ value: 'newest', label: 'Newest' }, { value: 'longest', label: 'Longest' }, { value: 'name', label: 'Name' }]} />
                </search>
            )}

            {unreachable && library.clips && (
                <div role="status" className="raised mt-6 flex items-start gap-3 rounded-[14px] p-4">
                    <CloudOff size={20} aria-hidden className="mt-0.5 shrink-0 text-warn" />
                    <p>
                        <strong className="font-semibold">The home server can't be reached.</strong>{' '}
                        <span className="text-neutral-400">Clips may not play until it's back.</span>
                    </p>
                </div>
            )}

            <div ref={results} className="mt-8">
                {!library.clips ? (unreachable ? (
                    <Blank title="The home server can't be reached" action={<Key className="min-h-11" onClick={() => void refresh()}>Try again</Key>}>
                        Your clips are safe. This page keeps trying on its own.
                    </Blank>
                ) : <Skeleton />) : clips.length === 0 ? (
                    <Blank title="No clips yet" action={<KeyLink href="#upload" tone="accent" className={LINK}>Upload a clip</KeyLink>}>
                        Clips show up here once they've been uploaded and processed.
                    </Blank>
                ) : shown.length === 0 ? (
                    <Blank title="No matches" action={<Key className="min-h-11" onClick={() => { onFilters(NO_FILTERS); search.current?.focus(); }}>Clear filters</Key>}>
                        {q ? `Nothing${folder && ` in ${folder}`}${uploader && ` from ${uploader}`} matches “${q}”.`
                            : uploader ? `${uploader} hasn't uploaded anything${folder && ` to ${folder}`}.` : `${folder} is empty.`}
                    </Blank>
                ) : groups.map(([name, list], g) => (
                    <section key={name} aria-label={name} className={cx('-mx-4 px-4 pb-10 sm:-mx-6 sm:px-6', g > 0 && 'lazy-group pt-2')}>
                        <h2 className={cx('mb-4 text-lg font-semibold text-neutral-300', sort !== 'newest' && 'sr-only')}>{name}</h2>
                        <ul className={GRID}>
                            {list.map((c, i) => (
                                <Card key={c.id} clip={c} featured={feature && g === 0 && i === 0} eager={g === 0 && i < 5} />
                            ))}
                        </ul>
                    </section>
                ))}
                {shown.length > limit && (
                    <div className="flex justify-center pb-10"><Key className="min-h-11 px-6" onClick={showMore}>Show more clips</Key></div>
                )}
            </div>
        </>
    );
}

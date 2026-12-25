import { useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { Check, CircleAlert, Film, UploadCloud, X } from 'lucide-react';
import { cx, Key, KeyLink, Listbox, Panel } from 'extruded/react';
import { report } from '../sentry';
import { getAppConfig, getFolders, uploadVideo } from '../utils/api';
import { clock, fileSize } from '../utils/clips';
import {
    applyShareableConfig, DISCORD_TIERS, getMaxTargetMb, predictQuality, probeVideoMeta,
    supportsShareableOnly, VERDICT_COPY, type VideoMeta,
} from '../utils/shareable';
import { LINK, SELECT } from './library/classes';
import { SwitchRow } from './library/ui';

const ROOT_FOLDER = 'Clips';

interface Item {
    id: string;
    file: File;
    meta?: VideoMeta;
    folder: string;
    smart: boolean;
    /** MB for the extra copy to share, or null for none. */
    cap: number | null;
    custom: boolean;
    keepFull: boolean;
    status: 'ready' | 'uploading' | 'uploaded' | 'failed';
    progress: number;
    error?: string;
}

type Options = Pick<Item, 'folder' | 'smart' | 'cap' | 'custom' | 'keepFull'>;

/** MKV files report no type in some browsers. */
const isVideo = (file: File) => file.type.startsWith('video/') || /\.mkv$/i.test(file.name);
const plural = (n: number) => (n === 1 ? '1 clip' : `${n} clips`);

function Row({ it, folders, defaultFolder, foldersFailed, set, remove, retry, applyToAll }: {
    it: Item; folders: string[]; defaultFolder: string; foldersFailed: boolean;
    set: (patch: Partial<Item>) => void; remove: () => void; retry: () => void; applyToAll?: () => void;
}) {
    const { file, meta, cap, smart } = it;
    const maxMb = getMaxTargetMb();
    const capTooBig = cap !== null && cap > maxMb;
    const verdict = VERDICT_COPY[cap ? predictQuality(cap, meta, file.size) : 'unknown'];
    const choices = [...new Set([defaultFolder, ...folders, it.folder])];
    const id = it.id;

    const status = {
        ready: `${fileSize(file.size)}${meta ? ` · ${clock(meta.durationSec)}` : ''}`,
        uploading: `Uploading, ${it.progress}%`,
        uploaded: `Uploaded to ${it.folder}`,
        failed: `Didn't upload: ${it.error}`,
    }[it.status];

    return (
        <li>
            <Panel className="p-4 sm:p-5">
                <div className="flex items-center gap-3">
                    {it.status === 'uploaded' ? <Check size={22} aria-hidden className="shrink-0 text-approve" />
                        : it.status === 'failed' ? <CircleAlert size={22} aria-hidden className="shrink-0 text-reject" />
                            : <Film size={22} aria-hidden className="shrink-0 text-neutral-500" />}
                    <div className="min-w-0 flex-1">
                        <h3 className="font-semibold [overflow-wrap:anywhere]">{file.name}</h3>
                        <p className={cx('text-sm [overflow-wrap:anywhere]', it.status === 'failed' ? 'text-reject' : 'text-neutral-500')}>{status}</p>
                    </div>
                    {it.status === 'failed' && <Key className="min-h-11 text-sm" onClick={retry}>Try again</Key>}
                    {(it.status === 'ready' || it.status === 'failed') && (
                        <Key size={44} tone="muted" onClick={remove} aria-label={`Remove ${file.name}`}><X size={18} aria-hidden /></Key>
                    )}
                </div>

                {it.status === 'uploading' && (
                    <div role="progressbar" aria-label={`Uploading ${file.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={it.progress}
                        className="well mt-4 h-2.5 overflow-hidden rounded-full">
                        <div className="fill h-full origin-left rounded-full bg-accent transition-transform" style={{ transform: `scaleX(${it.progress / 100})` }} />
                    </div>
                )}

                {it.status === 'ready' && (
                    <fieldset className="mt-4">
                        <legend className="sr-only">Options for {file.name}</legend>
                        <div className="grid gap-4 sm:grid-cols-2">
                            <div>
                                <label className="block text-sm font-semibold text-neutral-400">
                                    Folder
                                    <Listbox label="Folder" value={it.folder} onChange={(folder) => set({ folder })} className={cx(SELECT, 'mt-1.5 flex w-full')}
                                        options={choices.map((f) => ({ value: f, label: f === defaultFolder ? `${f} (suggested)` : f }))} />
                                </label>
                                {foldersFailed && <p className="mt-2 text-sm text-warn">Couldn't load the other folders.</p>}
                            </div>
                            <div>
                                <label className="block text-sm font-semibold text-neutral-400">
                                    Small copy for sharing
                                    <Listbox<number | 'custom'>
                                        label="Small copy for sharing"
                                        value={it.custom ? 'custom' : cap ?? 0} disabled={!smart} className={cx(SELECT, 'mt-1.5 flex w-full')}
                                        onChange={(v) => v === 'custom'
                                            ? set({ custom: true, cap: cap ?? 100 })
                                            : set({ custom: false, cap: v || null, keepFull: true })}
                                        options={[
                                            { value: 0, label: 'None' },
                                            ...DISCORD_TIERS.map((t) => ({ value: t.mb, label: `${t.label}, Discord ${t.note === 'Free' ? 'free' : t.note}` })),
                                            { value: 'custom', label: 'Custom size' },
                                        ]}
                                    />
                                </label>
                                {smart && it.custom && (
                                    <label className="mt-3 flex items-center justify-between gap-3 text-sm font-semibold text-neutral-400">
                                        Size in MB
                                        <input type="number" inputMode="numeric" min={1} max={maxMb} value={cap ?? ''}
                                            aria-invalid={capTooBig || undefined} aria-describedby={`cap-${id}`}
                                            onChange={(e) => set({ cap: +e.target.value || null })}
                                            className="well num min-h-11 w-24 rounded-[12px] px-3 text-base text-neutral-100" />
                                    </label>
                                )}
                                {smart && cap !== null && (
                                    <p id={`cap-${id}`} role="status" className={cx('mt-2 flex items-center gap-2 text-sm', capTooBig ? 'text-reject' : 'text-neutral-400')}>
                                        {capTooBig ? `The most is ${maxMb} MB.` : <><span aria-hidden className={cx('h-2 w-2 shrink-0 rounded-full', verdict.dot)} />{verdict.text}</>}
                                    </p>
                                )}
                            </div>
                        </div>
                        <div className="mt-4 flex flex-col gap-2">
                            <SwitchRow id={`smart-${id}`} checked={smart} hint={smart ? 'Smaller file, evened-out volume' : 'Saved exactly as it is'}
                                onChange={(e) => set(e.target.checked ? { smart: true } : { smart: false, cap: null, custom: false, keepFull: true })}>
                                Smart processing
                            </SwitchRow>
                            {smart && cap !== null && supportsShareableOnly() && (
                                <SwitchRow id={`full-${id}`} checked={it.keepFull} onChange={(e) => set({ keepFull: e.target.checked })}
                                    hint={it.keepFull ? 'You get both files' : 'You only get the small copy'}>Keep full quality too</SwitchRow>
                            )}
                        </div>
                        {applyToAll && <Key className="mt-4 min-h-11 text-sm" onClick={applyToAll}>Use these options for every clip</Key>}
                    </fieldset>
                )}
            </Panel>
        </li>
    );
}

export default function Upload({ hasLibrary }: { hasLibrary: boolean }) {
    const [items, setItems] = useState<Item[]>([]);
    const [folders, setFolders] = useState<string[]>([]);
    const [foldersFailed, setFoldersFailed] = useState(false);
    const [defaultFolder, setDefaultFolder] = useState(ROOT_FOLDER);
    const [over, setOver] = useState(false);
    const [note, setNote] = useState('');
    const input = useRef<HTMLInputElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    const toLibrary = useRef<HTMLAnchorElement>(null);

    const ready = items.filter((i) => i.status === 'ready');
    const uploading = items.some((i) => i.status === 'uploading');
    const finished = items.length > 0 && items.every((i) => i.status === 'uploaded');
    const blocked = ready.some((i) => i.smart && i.cap !== null && i.cap > getMaxTargetMb());

    const update = (id: string, patch: Partial<Item>) => setItems((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch } : x)));

    useEffect(() => {
        void Promise.allSettled([getFolders(), getAppConfig()]).then(([foldersResult, configResult]) => {
            if (foldersResult.status === 'fulfilled') setFolders(foldersResult.value);
            else {
                setFoldersFailed(true);
                report(foldersResult.reason, 'upload');
            }
            const config = configResult.status === 'fulfilled' ? configResult.value : null;
            applyShareableConfig(config?.shareable);
            const suggested = config?.default_folder || ROOT_FOLDER;
            // clips added before the answer came back
            setItems((xs) => xs.map((x) => (x.status === 'ready' && x.folder === ROOT_FOLDER ? { ...x, folder: suggested } : x)));
            setDefaultFolder(suggested);
        });
    }, []);

    // The upload button that had focus is gone now.
    useEffect(() => {
        if (finished && (!document.activeElement || document.activeElement === document.body)) (toLibrary.current ?? heading.current)?.focus();
    }, [finished]);

    // An upload is a browser request, so leaving the page ends it.
    useEffect(() => {
        if (!uploading) return;
        const warn = (e: BeforeUnloadEvent) => e.preventDefault();
        addEventListener('beforeunload', warn);
        return () => removeEventListener('beforeunload', warn);
    }, [uploading]);

    const add = (files: File[]) => {
        if (!files.length) return;
        const videos = files.filter(isVideo);
        const added: Item[] = videos.map((file) => ({
            id: crypto.randomUUID(), file, folder: defaultFolder, smart: true, cap: null, custom: false, keepFull: true,
            status: 'ready', progress: 0,
        }));
        setItems((xs) => [...xs.filter((x) => x.status !== 'uploaded'), ...added]);
        const skipped = files.length - videos.length;
        setNote([videos.length && `${plural(videos.length)} added.`, skipped && `${skipped === 1 ? "1 file wasn't" : `${skipped} files weren't`} a video, so ${skipped === 1 ? 'it was' : 'they were'} skipped.`].filter(Boolean).join(' '));
        // Read locally, so the size choices can predict quality without asking the server.
        for (const { id, file } of added) void probeVideoMeta(file).then((meta) => meta && update(id, { meta }));
    };

    const send = async (it: Item) => {
        update(it.id, { status: 'uploading', progress: 0, error: undefined });
        const cap = it.smart && it.cap ? it.cap : undefined;
        const result = await uploadVideo(it.file, it.smart, it.folder,
            ({ progress }) => update(it.id, { progress }), cap, cap ? it.keepFull : true);
        if (result.success) {
            update(it.id, { status: 'uploaded', progress: 100 });
        } else {
            update(it.id, { status: 'failed', error: result.error });
            report(result.cause ?? new Error(result.error), 'upload', { size: it.file.size, folder: it.folder, smart: it.smart, cap });
        }
        return result.success;
    };

    const uploadAll = async () => {
        setNote('');
        const results = await Promise.all(ready.map(send));
        const failed = results.filter((ok) => !ok).length;
        if (failed) setNote(`${plural(failed)} didn't upload.`);
    };

    const onPaste = (e: ClipboardEvent) => {
        if (e.clipboardData.files.length) add([...e.clipboardData.files]);
    };

    return (
        <div className="mx-auto max-w-3xl" onPaste={onPaste}>
            <h1 ref={heading} tabIndex={-1} className="text-3xl font-bold tracking-tight outline-none sm:text-4xl">Upload</h1>

            <div
                onDragOver={(e) => { e.preventDefault(); setOver(true); }}
                onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false); }}
                onDrop={(e) => { e.preventDefault(); setOver(false); add([...e.dataTransfer.files]); }}
                className={cx('well-deep mt-5 flex flex-col items-center gap-3 rounded-[18px] px-6 py-9 text-center outline-2 -outline-offset-8 outline-dashed',
                    over ? 'outline-accent' : 'outline-neutral-700')}
            >
                <UploadCloud size={36} aria-hidden className={over ? 'text-accent' : 'text-neutral-500'} />
                <p className="text-neutral-400">
                    <span className="[@media(hover:none)]:hidden">Drop or paste videos here, or pick them from your device.</span>
                    <span className="[@media(hover:hover)]:hidden">Pick videos from your device.</span>
                </p>
                <Key tone="accent" className="min-h-11" onClick={() => input.current?.click()}>Choose videos</Key>
                <input ref={input} type="file" multiple accept="video/*,.mkv" hidden
                    onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ''; }} />
            </div>
            <p role="status" className="mt-3 min-h-6 text-sm text-neutral-400">
                {!finished ? note : hasLibrary ? "All uploaded. They'll be in the library once they're processed." : 'All uploaded.'}
            </p>

            {items.length > 0 && (
                <>
                    <h2 className="sr-only">Clips to upload</h2>
                    <ul className="mt-3 flex flex-col gap-6">
                        {items.map((it) => (
                            <Row key={it.id} it={it} folders={folders} defaultFolder={defaultFolder} foldersFailed={foldersFailed}
                                set={(patch) => update(it.id, patch)}
                                remove={() => { setItems((xs) => xs.filter((x) => x.id !== it.id)); setNote(`Removed ${it.file.name}`); heading.current?.focus(); }}
                                retry={() => void send(it)}
                                applyToAll={ready.length > 1 && it === ready[0] ? () => {
                                    const options: Options = { folder: it.folder, smart: it.smart, cap: it.cap, custom: it.custom, keepFull: it.keepFull };
                                    setItems((xs) => xs.map((x) => (x.status === 'ready' ? { ...x, ...options } : x)));
                                    setNote('Options copied to every clip.');
                                } : undefined} />
                        ))}
                    </ul>
                    <div className="mt-6">
                        {finished ? hasLibrary && <KeyLink ref={toLibrary} href="#library" className={cx(LINK, 'w-full')}>Go to library</KeyLink> : (
                            <Key tone="accent" disabled={!ready.length || blocked} className="min-h-13 w-full text-base" onClick={() => void uploadAll()}>
                                {uploading && !ready.length ? 'Uploading…' : `Upload ${plural(ready.length)}`}
                            </Key>
                        )}
                    </div>
                </>
            )}
        </div>
    );
}

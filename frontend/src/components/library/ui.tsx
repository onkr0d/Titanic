import { useState, type ReactNode } from 'react';
import type { SwitchProps } from 'extruded/react';
import { Download, Film } from 'lucide-react';
import { cx, KeyLink, Switch } from 'extruded/react';
import { trackDownload } from '../../utils/plays';
import type { Clip } from '../../utils/clips';
import { LINK } from './classes';

export function Meter({ value, max, label, valueText }: { value: number; max: number; label: string; valueText: string }) {
    return (
        <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} aria-valuetext={valueText}
            className="well h-2.5 w-full overflow-hidden rounded-full">
            <div className="fill h-full rounded-full bg-accent" style={{ width: `${(value / max) * 100}%` }} />
        </div>
    );
}

export function SwitchRow({ id, hint, children, ...rest }: SwitchProps & { id: string; hint: string; children: ReactNode }) {
    return (
        <label htmlFor={id} className="flex min-h-11 cursor-pointer items-center justify-between gap-4">
            <span className="text-sm">
                <span className="block font-semibold text-neutral-300">{children}</span>
                <span id={`${id}-hint`} className="text-neutral-500">{hint}</span>
            </span>
            <Switch id={id} aria-describedby={`${id}-hint`} {...rest} />
        </label>
    );
}

const POSTER_RETRIES = [2000, 5000, 15_000];

export function Poster({ clip, className, ...rest }: { clip: Clip; className?: string; loading?: 'eager' | 'lazy'; fetchPriority?: 'high' }) {
    const [failure, setFailure] = useState({ src: clip.poster, tries: 0 });
    const tries = failure.src === clip.poster ? failure.tries : 0;
    if (!clip.poster || tries > POSTER_RETRIES.length) {
        return <span className={cx('well grid place-items-center text-neutral-500', className)}><Film size={24} aria-hidden /></span>;
    }
    const onError = () => { setTimeout(() => setFailure({ src: clip.poster, tries: tries + 1 }), POSTER_RETRIES[tries] ?? 0); };
    // a new key makes the browser ask again
    return <img key={tries} src={clip.poster} onError={onError} alt="" width={640} height={360} decoding="async" className={cx('object-cover', className)} {...rest} />;
}

export function Blank({ title, children, action }: { title: string; children: ReactNode; action: ReactNode }) {
    return (
        <div className="well flex flex-col items-center gap-3 rounded-[18px] px-6 py-16 text-center">
            <Film size={32} aria-hidden className="text-neutral-500" />
            <h2 className="text-xl font-semibold">{title}</h2>
            <p className="max-w-sm text-neutral-400">{children}</p>
            <div className="mt-2">{action}</div>
        </div>
    );
}

export function DownloadLink({ clip, iconOnly, className }: { clip: Clip; iconOnly?: boolean; className?: string }) {
    return (
        <KeyLink
            href={clip.download}
            size={iconOnly ? 44 : undefined}
            tone={iconOnly ? undefined : 'accent'}
            aria-label={iconOnly ? `Download ${clip.title}` : undefined}
            className={cx(!iconOnly && LINK, className)}
            onClick={() => trackDownload(clip)}
        >
            <Download size={18} aria-hidden />
            {!iconOnly && 'Download'}
        </KeyLink>
    );
}

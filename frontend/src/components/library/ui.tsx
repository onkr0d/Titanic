import type { ReactNode } from 'react';
import { Download, Film } from 'lucide-react';
import { cx, KeyLink } from 'extruded/react';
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

export function Poster({ clip, className, ...rest }: { clip: Clip; className?: string; loading?: 'eager' | 'lazy'; fetchPriority?: 'high' }) {
    if (!clip.poster) {
        return <span className={cx('well grid place-items-center text-neutral-500', className)}><Film size={24} aria-hidden /></span>;
    }
    return <img src={clip.poster} alt="" width={640} height={360} decoding="async" className={cx('object-cover', className)} {...rest} />;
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

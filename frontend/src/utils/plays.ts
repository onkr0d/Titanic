import { report } from '../sentry';
import { reportPlay, type PlayReport } from './api';
import type { Clip } from './clips';

function device(video?: HTMLVideoElement): PlayReport['device'] {
    if (video?.remote?.state === 'connected') return 'tv';
    const { userAgent, maxTouchPoints } = navigator;
    // iPads call themselves Macs; Android tablets leave out "Mobile"
    if (/iPad|Tablet/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)
        || (/Android/.test(userAgent) && !/Mobile/.test(userAgent))) return 'tablet';
    return /Mobi/.test(userAgent) ? 'phone' : 'desktop';
}

let failed = false;

async function send(play: PlayReport) {
    try {
        await reportPlay(play);
    } catch (error) {
        // Reports repeat every 30 seconds, so once per visit is enough.
        if (!failed) report(error, 'plays');
        failed = true;
    }
}

export function trackDownload(clip: Clip) {
    void send({
        play_id: crypto.randomUUID(), clip_id: clip.id, folder: clip.folder, device: device(),
        duration: clip.duration ?? 0, elapsed: 0, watched: 0, furthest: 0, downloaded: true,
    });
}

/** Adds up what was actually watched, leaving out the parts that were skipped. */
export class Viewing {
    private readonly id = crypto.randomUUID();
    private startedAt = 0;
    private position = 0;
    private watched = 0;
    private furthest = 0;
    private sent = 0;

    constructor(private readonly clip: Clip) {}

    tick(video: HTMLVideoElement) {
        const step = video.currentTime - this.position;
        this.position = video.currentTime;
        // timeupdate fires about once a second at worst, in a background tab, so a bigger step is a seek
        if (video.seeking || step <= 0 || step > 2 * Math.max(1, video.playbackRate)) return;
        this.startedAt ||= Date.now();
        this.watched += step;
        this.furthest = Math.max(this.furthest, this.position);
    }

    flush(video: HTMLVideoElement) {
        if (this.watched < 1 || this.watched === this.sent) return;
        this.sent = this.watched;
        void send({
            play_id: this.id, clip_id: this.clip.id, folder: this.clip.folder, device: device(video),
            duration: Number.isFinite(video.duration) ? video.duration : this.clip.duration ?? 0,
            elapsed: (Date.now() - this.startedAt) / 1000, watched: this.watched, furthest: this.furthest,
        });
    }
}

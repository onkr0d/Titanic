import { expect, test } from 'bun:test';
import { clock, fileSize, foldersOf, groupByDate, spoken, titleOf, toClip, when, type ApiClip } from '../src/utils/clips';

const now = new Date(2026, 11, 20, 15);
const make = (changes: Partial<ApiClip>) => toClip({
    id: 'a', path: 'a.mp4', name: 'a.mp4', folder: '', size: 1, modified: 0, duration: 1,
    url: '/v/a', download_url: '/v/a&dl=1', thumbnail_url: null, ...changes,
}, 'https://api');
const at = (...date: [number, number, number]) => make({ modified: new Date(...date).getTime() / 1000 });

test('recorder filenames become readable', () => {
    expect(titleOf('Subnautica 2 2026.10.12 - 22.41.10.05.DVR.mp4', now)).toMatch(/^Subnautica 2, Oct 12(,| at) 10:41\sPM$/);
    expect(titleOf('Subnautica 2025.10.12 - 22.41.10.05.mp4', now)).toMatch(/^Subnautica, Oct 12, 2025(,| at) 10:41\sPM$/);
    expect(titleOf('2026-12-19 23-41-12.mkv', now)).toMatch(/^Dec 19(,| at) 11:41\sPM$/);
});

test('other filenames only lose their extension', () => {
    for (const name of ['final true ending', 'v1.2 test', 'Untitled video - Made with Clipchamp (3)', '2026 recap']) {
        expect(titleOf(`${name}.mp4`, now)).toBe(name);
    }
});

test('clips get full links and a folder name', () => {
    const clip = make({ thumbnail_url: '/t/a' });
    expect(clip).toMatchObject({ src: 'https://api/v/a', download: 'https://api/v/a&dl=1', poster: 'https://api/t/a', folder: 'Clips' });
    expect(make({}).poster).toBeNull();
    expect(foldersOf([make({ folder: 'b' }), make({ folder: 'a/c' }), make({ folder: 'b' })])).toEqual(['a/c', 'b']);
});

test('lengths', () => {
    expect([0, 65, 3599.9, 9996, NaN].map(clock)).toEqual(['0:00', '1:05', '59:59', '2:46:36', '–:––']);
    expect([0, 65, 3600, 9996, NaN].map(spoken)).toEqual(['0 sec', '1 min 5 sec', '1 hr', '2 hr 46 min 36 sec', 'unknown length']);
});

test('sizes', () => {
    expect([1, 5e7, 1.2e9].map(fileSize)).toEqual(['1 MB', '48 MB', '1.1 GB']);
});

test('dates', () => {
    expect(when(new Date(2026, 11, 20, 1), now)).toBe('Today');
    expect(when(new Date(2026, 11, 19, 23), now)).toBe('Yesterday');
    expect(when(new Date(2026, 10, 2), now)).toBe('Nov 2');
    expect(when(new Date(2025, 10, 2), now)).toBe('Nov 2, 2025');
    const groups = groupByDate([at(2026, 11, 20), at(2026, 11, 18), at(2026, 11, 2), at(2026, 10, 2), at(2025, 11, 2)], now);
    expect(groups.map(([name, clips]) => [name, clips.length])).toEqual([
        ['This week', 2], ['Earlier in December', 1], ['November', 1], ['December 2025', 1],
    ]);
});

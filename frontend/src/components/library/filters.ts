/** An empty folder or uploader means all of them. */
export interface Filters { query: string; folder: string; uploader: string; sort: 'newest' | 'longest' | 'name'; limit: number }

export const PAGE = 60;
export const NO_FILTERS: Filters = { query: '', folder: '', uploader: '', sort: 'newest', limit: PAGE };

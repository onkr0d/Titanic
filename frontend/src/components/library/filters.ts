/** An empty folder means all of them. */
export interface Filters { query: string; folder: string; sort: 'newest' | 'longest' | 'name'; limit: number }

export const PAGE = 60;
export const NO_FILTERS: Filters = { query: '', folder: '', sort: 'newest', limit: PAGE };

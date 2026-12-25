import axios from 'axios';
import { getToken } from "firebase/app-check";
import { appCheck, auth } from '../firebase';
import { toClip, type ApiClip, type Clip } from './clips';
import type { ShareableConfig } from './shareable';

// if in dev, use the emulator
const API_ORIGIN = import.meta.env.DEV ? 'http://localhost:6969' : 'https://compress.ivan.boston';
const API_BASE_URL = API_ORIGIN + '/api';

export interface UploadResponse {
    success: boolean;
    error?: string;
    cause?: unknown;
}

export interface HealthCheckResponse {
    status: string;
}

export interface DiskSpaceInfo {
    total: number;
    used: number;
    free: number;
}

export interface FoldersResponse {
    folders: string[];
}

export interface AppConfig {
    default_folder: string | null;
    shareable?: ShareableConfig;
}

export interface UploadProgress {
    progress: number;
    loaded: number;
    total: number;
}

async function authHeaders(): Promise<Record<string, string>> {
    const user = auth.currentUser;
    if (!user) throw new Error('User not authenticated');
    const idToken = await user.getIdToken(/* forceRefresh */ false);
    const { token: appCheckToken } = await getToken(appCheck);
    return {
      Authorization: `Bearer ${idToken}`,
      'X-Firebase-AppCheck': appCheckToken,
    };
  }
  

// chat what's the overhead of sending 2 get requests at the same time on the same timer
// what if we combine them into one 🤑🤑🤑
// they pay me the big bucks for these kinds of opimizations 🔥

export const checkBackendHealth = async (): Promise<boolean> => {
    try {
        const headers = await authHeaders();
        const response = await fetch(`${API_BASE_URL}/health`, {
            headers
        });
        return response.ok;
    } catch {
        return false;
    }
};

export const getDiskSpace = async (): Promise<DiskSpaceInfo | null> => {
    try {
        const headers = await authHeaders();
        const response = await fetch(`${API_BASE_URL}/space`, {
            headers
        });

        if (!response.ok) {
            throw new Error('Failed to fetch disk space information');
        }

        return await response.json();
    } catch (error) {
        console.error('Error fetching disk space:', error);
        return null;
    }
};

export interface LibraryContents {
    clips: Clip[];
    /** Names that clips can be filtered by and given to. */
    people: string[];
}

/** Null if this account isn't allowed to see the library. */
export const getLibrary = async (): Promise<LibraryContents | null> => {
    const response = await fetch(`${API_BASE_URL}/library`, { headers: await authHeaders() });
    if (response.status === 403) return null;
    if (!response.ok) {
        throw new Error(`Failed to fetch library (HTTP ${response.status})`);
    }
    const { clips, people = [] }: { clips: ApiClip[]; people?: string[] } = await response.json();
    return { clips: clips.map((clip) => toClip(clip, API_ORIGIN)), people };
};

export const setUploader = async (clip: Clip, uploader: string | null): Promise<void> => {
    const response = await fetch(`${API_BASE_URL}/uploader`, {
        method: 'PUT',
        headers: { ...await authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: clip.path, uploader }),
    });
    if (!response.ok) {
        throw new Error(`Failed to change an uploader (HTTP ${response.status})`);
    }
};

/** One viewing. Resent with running totals, so the last report wins. */
export interface PlayReport {
    play_id: string;
    clip_id: string;
    folder: string;
    device: 'phone' | 'tablet' | 'desktop' | 'tv';
    duration: number;
    /** Seconds since this viewing started. */
    elapsed: number;
    watched: number;
    furthest: number;
    downloaded?: boolean;
}

export const reportPlay = async (report: PlayReport): Promise<void> => {
    const response = await fetch(`${API_BASE_URL}/plays`, {
        method: 'POST',
        headers: { ...await authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(report),
        keepalive: true, // outlives the page when the tab closes
    });
    if (!response.ok) {
        throw new Error(`Failed to report a play (HTTP ${response.status})`);
    }
};

export const getFolders = async (): Promise<string[]> => {
    const headers = await authHeaders();
    const response = await fetch(`${API_BASE_URL}/folders`, {
        headers
    });

    if (!response.ok) {
        throw new Error(`Failed to fetch folders (HTTP ${response.status})`);
    }

    const data: FoldersResponse = await response.json();
    return data.folders;
};

export const getAppConfig = async (): Promise<AppConfig | null> => {
    try {
        const headers = await authHeaders();
        const response = await fetch(`${API_BASE_URL}/config`, {
            headers
        });

        if (!response.ok) {
            throw new Error('Failed to fetch app config');
        }

        return await response.json();
    } catch (error) {
        console.error('Error fetching app config:', error);
        return null;
    }
};

export const uploadVideo = async (
    file: File,
    shouldCompress: boolean = true,
    folder?: string,
    onProgress?: (progress: UploadProgress) => void,
    targetSizeMb?: number,
    keepFullQuality: boolean = true
): Promise<UploadResponse> => {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('shouldCompress', shouldCompress.toString());
    if (folder) {
        formData.append('folder', folder);
    }
    // When set, the backend also produces a size-capped shareable copy for Discord.
    if (targetSizeMb) {
        formData.append('targetSizeMb', targetSizeMb.toString());
        if (!keepFullQuality) {
            formData.append('keepFullQuality', 'false');
        }
    }

    try {
        const headers = await authHeaders();
        await axios.post(`${API_BASE_URL}/upload`, formData, {
            headers,
            onUploadProgress: (progressEvent) => {
                if (onProgress && progressEvent.total) {
                    onProgress({
                        progress: Math.round((progressEvent.loaded * 100) / progressEvent.total),
                        loaded: progressEvent.loaded,
                        total: progressEvent.total
                    });
                }
            }
        });

        return { success: true };
    } catch (error) {
        // The server's explanation, such as an invalid folder name, beats axios's status line.
        const reason = axios.isAxiosError(error) ? error.response?.data?.error : undefined;
        return {
            success: false,
            error: reason ?? (error instanceof Error ? error.message : 'Upload failed'),
            cause: error,
        };
    }
};
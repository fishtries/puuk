import {
  apiClient,
  ApiRequestError,
  assertApiSessionCurrent,
  authorizedFetch,
  captureApiSession,
} from './client.ts';
import type {
  Album,
  AlbumDetail,
  AlbumEditPayloadDTO,
  AlbumEditResult,
  Playlist,
  SearchResults,
  Track,
  TrackEditPayloadDTO,
  MetadataSearchResultDTO,
  LyricsSearchResultDTO,
} from '../types/track.ts';

export interface LyricsResponse {
  lyrics: string | null;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
  isSynced: boolean;
  lyricsSource?: string | null;
  lyricsStatus?: string | null;
  lyricsLanguage?: string | null;
}

export async function fetchLyrics(trackId: string, force = false): Promise<LyricsResponse> {
  try {
    return await apiClient<LyricsResponse>(`/api/tracks/${trackId}/lyrics${force ? '?force=true' : ''}`);
  } catch {
    return { lyrics: null, isSynced: false };
  }
}

export async function fetchTracks(params?: { search?: string; limit?: number; offset?: number }): Promise<Track[]> {
  const query = new URLSearchParams();
  if (params?.search) query.append('q', params.search);
  if (params?.limit) query.append('limit', params.limit.toString());
  if (params?.offset) query.append('offset', params.offset.toString());
  return apiClient<Track[]>(`/api/tracks${query.toString() ? `?${query.toString()}` : ''}`);
}

export async function fetchTrack(trackId: string): Promise<Track> {
  return apiClient<Track>(`/api/tracks/${trackId}`);
}

export async function requestRecordingReview(trackId: string, revision: string): Promise<string> {
  const result = await apiClient<{ status: string }>(`/api/tracks/${encodeURIComponent(trackId)}/recording-review`, {
    method: 'POST',
    body: JSON.stringify({ revision }),
  });
  return result.status;
}

export async function fetchAlbums(): Promise<Album[]> {
  return apiClient<Album[]>('/api/albums');
}

export async function fetchAlbumDetail(albumId: string): Promise<AlbumDetail> {
  return apiClient<AlbumDetail>(`/api/albums/${albumId}`);
}

export async function updateAlbum(
  albumId: string | number,
  payload: AlbumEditPayloadDTO
): Promise<AlbumEditResult> {
  return apiClient<AlbumEditResult>(`/api/albums/${albumId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function fetchPlaylists(): Promise<Playlist[]> {
  return apiClient<Playlist[]>('/api/playlists');
}

export async function fetchPlaylist(playlistId: string | number): Promise<Playlist> {
  return apiClient<Playlist>(`/api/playlists/${playlistId}`);
}

export interface PlaylistDetail {
  playlist: Playlist;
  tracks: Track[];
}

export async function fetchPlaylistTracks(playlistId: string | number): Promise<PlaylistDetail> {
  return apiClient<PlaylistDetail>(`/api/playlists/${playlistId}`);
}

export interface PlaylistCreatePayload {
  name: string;
  is_public?: boolean;
}

export interface PlaylistUpdatePayload {
  name: string;
  is_public?: boolean;
}

export type AddTrackToPlaylistStatus = 'added' | 'already_exists';

export async function createPlaylist(payload: PlaylistCreatePayload): Promise<Playlist> {
  return apiClient<Playlist>('/api/playlists', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updatePlaylist(
  playlistId: string | number,
  payload: PlaylistUpdatePayload
): Promise<{ status: string }> {
  return apiClient<{ status: string }>(`/api/playlists/${playlistId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function deletePlaylist(playlistId: string | number): Promise<{ status: string }> {
  return apiClient<{ status: string }>(`/api/playlists/${playlistId}`, {
    method: 'DELETE',
  });
}

export async function addTrackToPlaylist(
  playlistId: string | number,
  trackId: string
): Promise<AddTrackToPlaylistStatus> {
  const response = await apiClient<{ status: AddTrackToPlaylistStatus }>(
    `/api/playlists/${playlistId}/tracks`,
    {
      method: 'POST',
      body: JSON.stringify({ track_id: trackId }),
    }
  );
  return response.status;
}

export async function removeTrackFromPlaylist(
  playlistId: string | number,
  trackId: string,
  entryId?: number,
): Promise<void> {
  const member = entryId == null ? `tracks/${trackId}` : `entries/${entryId}`;
  await apiClient<{ status: string }>(`/api/playlists/${playlistId}/${member}`, {
    method: 'DELETE',
  });
}

export async function reorderPlaylistTracks(
  playlistId: string | number,
  trackIds: string[],
  entryIds?: number[],
): Promise<void> {
  await apiClient<{ status: string }>(`/api/playlists/${playlistId}/tracks/order`, {
    method: 'PUT',
    body: JSON.stringify(entryIds ? { entry_ids: entryIds } : { track_ids: trackIds }),
  });
}

export async function fetchFavorites(): Promise<Track[]> {
  return apiClient<Track[]>('/api/favorites');
}

export async function toggleLikeTrack(trackId: string, isLiked: boolean): Promise<{ is_liked: boolean }> {
  const method = isLiked ? 'DELETE' : 'POST';
  return apiClient<{ is_liked: boolean }>(`/api/tracks/${trackId}/like`, {
    method,
  });
}

export async function recordTrackHistory(trackId: string): Promise<void> {
  try {
    await apiClient<void>(`/api/tracks/${trackId}/history`, {
      method: 'POST',
    });
  } catch {
    // Ignore history recording errors
  }
}

export async function fetchHistory(limit = 50): Promise<Track[]> {
  return apiClient<Track[]>(`/api/history?limit=${limit}`);
}

export async function searchTracks(query: string, limit = 30): Promise<SearchResults> {
  const params = new URLSearchParams({ q: query, limit: limit.toString() });
  return apiClient<SearchResults>(`/api/search?${params.toString()}`);
}

export function getCoverUrl(
  item?: Track | Album | Playlist | { id?: string; cover_id?: string; coverArt?: string; cover_version?: number } | string | null
): string {
  if (!item) return '';

  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (!trimmed) return '';
    const apiIndex = trimmed.indexOf('/api/cover/');
    if (apiIndex !== -1) {
      return trimmed.slice(apiIndex);
    }
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return trimmed;
    }
    return `/api/cover/${trimmed}`;
  }

  const versionSuffix = typeof item === 'object' && item && 'cover_version' in item && typeof item.cover_version === 'number'
    ? `?v=${item.cover_version}`
    : '';

  if (item.coverArt) {
    const apiIndex = item.coverArt.indexOf('/api/cover/');
    if (apiIndex !== -1) {
      const base = item.coverArt.slice(apiIndex);
      return versionSuffix && !base.includes('?v=') ? `${base}${versionSuffix}` : base;
    }
    return item.coverArt;
  }

  const id = item.cover_id || item.id;
  if (id) {
    return `/api/cover/${id}${versionSuffix}`;
  }

  return '';
}

async function requestUpdatedTrack(trackId: string, suffix: string, options: RequestInit): Promise<Track> {
  const result = await apiClient<{ track: Track }>(`/api/tracks/${encodeURIComponent(trackId)}${suffix}`, options);
  if (result?.track?.id !== trackId) throw new Error('Unexpected track in metadata response');
  return result.track;
}

export async function updateTrackMetadata(
  trackId: string,
  payload: TrackEditPayloadDTO
): Promise<Track> {
  return requestUpdatedTrack(trackId, '', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function searchMetadata(query: string): Promise<MetadataSearchResultDTO[]> {
  const params = new URLSearchParams({ q: query });
  return apiClient<MetadataSearchResultDTO[]>(`/api/search/metadata?${params.toString()}`);
}

export async function searchOnlineLyrics(query: string): Promise<LyricsSearchResultDTO[]> {
  const params = new URLSearchParams({ q: query });
  return apiClient<LyricsSearchResultDTO[]>(`/api/search/lyrics?${params.toString()}`);
}

export async function resyncTrack(trackId: string): Promise<Track> {
  return requestUpdatedTrack(trackId, '/resync', {
    method: 'POST',
  });
}

export interface TrackDeletionResult {
  status: string;
  file_deleted: boolean;
}

export async function deleteTrack(trackId: string): Promise<TrackDeletionResult> {
  return apiClient<TrackDeletionResult>(`/api/tracks/${trackId}`, {
    method: 'DELETE',
  });
}

export interface ReplaceTrackAudioOptions {
  file?: File;
  url?: string;
  metadataMode?: 'keep' | 'from_audio';
  signal?: AbortSignal;
}

const REPLACE_ERROR_MESSAGES: Record<string, string> = {
  invalid_replace_source: 'Укажите файл или ссылку для замены трека',
  invalid_metadata_mode: 'Выбран некорректный режим метаданных',
  track_not_found: 'Трек не найден в библиотеке',
  empty_file: 'Выбран пустой аудиофайл',
  entity_too_large: 'Файл слишком большой (максимум 500 МБ)',
  invalid_audio: 'Неподдерживаемый или повреждённый аудиофайл',
  invalid_link: 'Укажите корректную HTTP/HTTPS-ссылку',
  link_not_single_track: 'Для замены нужна ссылка на один трек, а не на альбом или плейлист',
  unsupported_link: 'Поддерживаются ссылки YouTube, Spotify, SoundCloud, VK Музыки и прямые аудиофайлы',
  forbidden_link: 'Ссылка ведёт на недопустимый сетевой адрес',
  download_rejected: 'Площадка отклонила или не отдала эту запись',
  download_temporary_error: 'Площадка временно недоступна, попробуйте позже',
  download_timeout: 'Превышено время ожидания загрузки по ссылке',
  download_failed: 'Не удалось скачать аудио по ссылке',
  link_downloader_unavailable: 'Загрузка по ссылке временно недоступна на сервере',
  delivery_busy: 'Сервер занят доставкой трека, попробуйте через секунду',
};

export class TrackReplaceError extends ApiRequestError {
  constructor(status: number, message: string) {
    super(status);
    this.message = message;
  }
}

export async function replaceTrackAudio(
  trackId: string,
  options: ReplaceTrackAudioOptions,
): Promise<Track> {
  const session = captureApiSession();
  const metadataMode = options.metadataMode ?? 'keep';
  let body: FormData | string;
  const headers: Record<string, string> = {};

  if (options.file) {
    const form = new FormData();
    form.append('file', options.file);
    form.append('metadata_mode', metadataMode);
    body = form;
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify({
      url: (options.url ?? '').trim(),
      metadata_mode: metadataMode,
    });
  }

  const response = await authorizedFetch(`/api/tracks/${encodeURIComponent(trackId)}/replace`, {
    method: 'POST',
    headers,
    body,
    signal: options.signal,
  });
  assertApiSessionCurrent(session);

  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    assertApiSessionCurrent(session);
    const code = typeof payload?.detail === 'object' && payload?.detail ? String(payload.detail.code || '') : '';
    const mapped =
      REPLACE_ERROR_MESSAGES[code] ??
      (response.status === 403
        ? 'Недостаточно прав для замены этого трека'
        : response.status === 401
          ? 'Требуется вход'
          : response.status === 413
            ? REPLACE_ERROR_MESSAGES.entity_too_large
            : `Не удалось заменить трек (${response.status})`);
    throw new TrackReplaceError(response.status, mapped);
  }

  const data = (await response.json()) as { track?: Track };
  assertApiSessionCurrent(session);
  if (!data?.track) {
    throw new TrackReplaceError(500, 'Сервер вернул некорректный ответ');
  }
  return data.track;
}


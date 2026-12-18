import { apiClient } from './client';
import { Track } from '../types/track';

export interface WaveProfileStats {
  user_id: number;
  track_count: number;
  favorites_count: number;
  feedback_count: number;
  last_updated?: string | null;
  is_personalized: boolean;
}

export async function fetchWaveQueue(params?: {
  currentTrackId?: string;
  previousTrackId?: string;
  mode?: 'start' | 'mix';
  probes?: string[];
  preview?: boolean;
  limit?: number;
  excludeTrackIds?: string[];
  queuedTrackIds?: string[];
  signal?: AbortSignal;
}): Promise<Track[]> {
  const query = new URLSearchParams();
  if (params?.currentTrackId) query.append('current_track_id', params.currentTrackId);
  if (params?.mode) query.append('mode', params.mode);
  if (params?.mode === 'start') {
    query.append('explain', 'true');
    if (params.preview) query.append('preview', 'true');
    for (const trackId of params.probes ?? []) query.append('probe_track_ids', trackId);
  }
  if (params?.previousTrackId) query.append('previous_track_id', params.previousTrackId);
  if (params?.limit) query.append('limit', params.limit.toString());
  const probes = new Set(params?.probes);
  const recent = (params?.excludeTrackIds ?? []).filter(id => !probes.has(id));
  for (const trackId of recent.slice(Math.max(0, recent.length + probes.size - 100))) {
    if (trackId) query.append('exclude_track_ids', trackId);
  }
  for (const trackId of params?.queuedTrackIds ?? []) {
    if (trackId && !probes.has(trackId)) query.append('queued_track_ids', trackId);
  }
  const queryString = query.toString();
  return apiClient<Track[]>(`/api/wave/queue${queryString ? `?${queryString}` : ''}`, { signal: params?.signal });
}

export async function sendWaveFeedback(
  trackId: string,
  eventType: 'like' | 'skip' | 'finish',
  listenDurationMs: number = 0,
  trackDurationMs: number = 0,
  context: 'wave' | 'manual' | 'unknown' = 'unknown',
  search?: { wave_search_id: string; wave_opening: boolean; wave_restarted: boolean },
): Promise<void> {
  await apiClient<{ status: string }>('/api/wave/feedback', {
    method: 'POST',
    body: JSON.stringify({
      event_id: globalThis.crypto?.randomUUID?.() ?? `web-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      occurred_at: new Date().toISOString(),
      client: 'web',
      ...search,
      context,
      track_id: trackId,
      event_type: eventType,
      listen_duration_ms: Math.max(0, Math.round(listenDurationMs)),
      track_duration_ms: Math.max(0, Math.round(trackDurationMs)),
    }),
  });
}

export async function fetchWaveProfileStats(): Promise<WaveProfileStats> {
  return apiClient<WaveProfileStats>('/api/user/profile-stats');
}

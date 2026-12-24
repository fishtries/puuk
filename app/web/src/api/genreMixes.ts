import { useQuery } from '@tanstack/react-query';
import type { Track } from '../types/track';
import { apiClient } from './client.ts';

export interface Genre {
  id: string;
  kind: 'family' | 'style';
  name_ru: string;
  name_en: string;
  track_count: number;
  parent_id: string | null;
  aliases: string[];
}

interface GenreCatalog {
  families: Genre[];
  styles: Genre[];
}

export async function fetchGenreCatalog(signal?: AbortSignal): Promise<GenreCatalog> {
  const { families, styles } = await apiClient<GenreCatalog>('/api/genre-mixes/catalog', { signal });
  if (!Array.isArray(families) || !Array.isArray(styles)) throw new Error('Некорректный каталог жанров');
  // The server also sends a per-track membership index for offline clients.
  // The web client only needs the two lists to render the catalog and search.
  return { families, styles };
}

export function useGenres(enabled = true) {
  return useQuery({
    queryKey: ['genre-mixes', 'catalog'],
    queryFn: ({ signal }) => fetchGenreCatalog(signal),
    staleTime: 60_000,
    enabled,
  });
}

export async function fetchGenreMix(genre: Genre, runId: string, signal?: AbortSignal): Promise<Track[]> {
  const { tracks } = await apiClient<{ tracks: Track[] }>('/api/genre-mixes/page', {
    method: 'POST',
    body: JSON.stringify({ kind: genre.kind, id: genre.id, run_id: runId, limit: 100 }),
    signal,
  });
  if (!Array.isArray(tracks)) throw new Error('Некорректный ответ при загрузке микса');
  return tracks;
}

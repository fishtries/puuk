import { useMemo } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { fetchAlbums, fetchPlaylists, searchTracks } from '../../api/tracks';
import { useDebounce } from '../../hooks/useDebounce';
import { useAuthStore } from '../../store/useAuthStore';
import type { Album, SearchResults, Track } from '../../types/track';

export function normalize(value: string) {
  return value.trim().toLowerCase().replaceAll('ё', 'е');
}

export function usePlaylists(enabled: boolean) {
  const userId = useAuthStore((state) => state.user?.id);
  return useQuery({
    queryKey: ['playlists', userId],
    queryFn: fetchPlaylists,
    enabled: enabled && userId != null,
    staleTime: 30_000,
  });
}

export function useAlbums(enabled: boolean, all: boolean) {
  const userId = useAuthStore((state) => state.user?.id);
  return useQuery({
    queryKey: all ? ['albums', userId] : ['albums', userId, 'saved'],
    queryFn: ({ signal }) => (all ? fetchAlbums() : apiClient<Album[]>('/api/albums/saved', { signal })),
    enabled: enabled && userId != null,
    staleTime: 60_000,
  });
}

const TRACK_PAGE_SIZE = 30;
type SearchPage = Partial<SearchResults> & { tracks: Track[]; next_offset: number | null };

export function useCatalogSearch(value: string, active: boolean, scope: 'catalog' | 'library' = 'catalog') {
  const userId = useAuthStore((state) => state.user?.id);
  const query = useDebounce(value.trim());
  const pending = query !== value.trim();
  const result = useInfiniteQuery({
    queryKey: ['search', scope, userId, query],
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }): Promise<SearchPage> => {
      if (scope === 'catalog' && pageParam === 0) {
        // The combined endpoint has no cursor. Peek at one extra row and
        // resume from that same row on the paginated track endpoint.
        const first = await searchTracks(query, TRACK_PAGE_SIZE + 1);
        return {
          ...first,
          tracks: first.tracks.slice(0, TRACK_PAGE_SIZE),
          next_offset: first.tracks.length > TRACK_PAGE_SIZE ? TRACK_PAGE_SIZE : null,
        };
      }
      const path = scope === 'library' ? '/api/library/search/tracks' : '/api/search/tracks';
      const params = new URLSearchParams({
        q: query,
        limit: String(TRACK_PAGE_SIZE),
        offset: String(pageParam),
      });
      return apiClient<SearchPage>(`${path}?${params}`, { signal });
    },
    getNextPageParam: (page) => page.next_offset,
    enabled: active && !pending && !!query && userId != null,
    staleTime: 15_000,
  });
  // Never show the previous query's matches during the debounce interval.
  const pages = pending ? undefined : result.data?.pages;
  const tracks = useMemo(() => {
    const rows = pages?.flatMap((page) => page.tracks) ?? [];
    return [...new Map(rows.map((track) => [track.id, track])).values()];
  }, [pages]);
  return { result, pending, data: pages?.[0], tracks };
}

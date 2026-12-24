import { toast } from 'sonner';
import { queryOptions } from '@tanstack/react-query';
import { fetchGenreMix, type Genre } from '../../api/genreMixes';
import { queryClient } from '../../api/queryClient';
import { fetchAlbumDetail, fetchFavorites, fetchPlaylistTracks, getCoverUrl } from '../../api/tracks';
import { useAuthStore } from '../../store/useAuthStore';
import { reserveCollectionPlayback, usePlayerStore } from '../../store/usePlayerStore';
import type { Album, Artist, Playlist, Track } from '../../types/track';
import { pluralTracksCount } from '../home/islands/genrePlaylistUtils';
import favoritesImage from '../../../../ios/puuk-ios/assets/favorites-cover.jpg';

export type CatalogItem = {
  key: string;
  name: string;
  subtitle?: string;
  image?: string;
  coverUrl?: string;
} & (
  | { kind: 'album'; album: Album }
  | { kind: 'artist'; artist: Artist }
  | { kind: 'playlist'; playlist: Playlist }
  | { kind: 'favorites' | 'history' | 'tracks' }
  | { kind: 'genre'; genre: Genre }
  | { kind: 'mix'; tracks: Track[] }
);

export const favoritesItem: CatalogItem = {
  key: 'favorites',
  kind: 'favorites',
  name: 'избранное',
  image: favoritesImage,
};
export const historyItem: CatalogItem = { key: 'history', kind: 'history', name: 'история прослушивания' };
export const tracksItem: CatalogItem = { key: 'tracks', kind: 'tracks', name: 'все треки' };

export function albumItem(album: Album): CatalogItem {
  return {
    kind: 'album',
    key: 'album-' + (album.share_id ?? album.id),
    album,
    name: album.title,
    subtitle: album.album_artist || album.artist,
    coverUrl: getCoverUrl(album),
  };
}
export function playlistItem(playlist: Playlist): CatalogItem {
  return {
    kind: 'playlist',
    key: 'playlist-' + playlist.id,
    playlist,
    name: playlist.name || playlist.title || 'Плейлист',
    subtitle: pluralTracksCount(playlist.track_count ?? 0),
    coverUrl: playlist.coverArt || playlist.cover_id ? getCoverUrl(playlist) : '',
  };
}
export function artistItem(artist: Artist): CatalogItem {
  return {
    kind: 'artist',
    key: 'artist-' + (artist.share_id || artist.id || artist.name),
    name: artist.name,
    artist,
    subtitle: 'исполнитель',
    coverUrl: artist.artwork_url || getCoverUrl(artist.coverArt || artist.cover_track_id),
  };
}

export function genreQuery(genre: Genre) {
  return queryOptions({
    queryKey: ['genre-mix', genre.kind, genre.id, useAuthStore.getState().user?.id],
    queryFn: ({ signal }) => fetchGenreMix(genre, crypto.randomUUID?.() ?? String(Date.now()), signal),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

async function resolveTracks(item: CatalogItem, renew: boolean) {
  const userId = useAuthStore.getState().user?.id;
  switch (item.kind) {
    case 'genre': {
      const query = genreQuery(item.genre);
      if (renew) await queryClient.invalidateQueries({ queryKey: query.queryKey, refetchType: 'none' });
      return queryClient.fetchQuery(query);
    }
    case 'mix':
      return item.tracks;
    case 'album': {
      const id = item.album.share_id ?? String(item.album.id);
      const album = await queryClient.fetchQuery({
        queryKey: ['album-tracks', id],
        queryFn: () => fetchAlbumDetail(id),
        staleTime: 60_000,
      });
      return album.tracks;
    }
    case 'playlist': {
      const id = String(item.playlist.id);
      const list = await queryClient.fetchQuery({
        queryKey: ['playlist', id, userId],
        queryFn: () => fetchPlaylistTracks(id),
        staleTime: 15_000,
      });
      return list.tracks;
    }
    case 'favorites':
      return queryClient.fetchQuery({
        queryKey: ['favorites', userId],
        queryFn: fetchFavorites,
        staleTime: 15_000,
      });
    case 'history':
      return usePlayerStore.getState().recentlyPlayed;
    default:
      return [];
  }
}

export async function playItem(item: CatalogItem, renew = false) {
  const current = reserveCollectionPlayback();
  const player = usePlayerStore.getState();
  if (!renew && player.sourceKey === item.key && player.currentTrack) return player.togglePlay();
  let tracks: Track[];
  try {
    tracks = await resolveTracks(item, renew);
  } catch {
    if (current()) toast.error('Не удалось загрузить подборку. Попробуйте ещё раз.');
    return;
  }
  if (!current()) return;
  if (!tracks.length) {
    toast.info('В подборке пока нет треков');
    return;
  }
  void player.playTrack(tracks[0], tracks, 'collection', 0, item.key);
}

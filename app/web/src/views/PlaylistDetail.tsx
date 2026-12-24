import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchFavorites, getCoverUrl, fetchPlaylistTracks, removeTrackFromPlaylist } from '../api/tracks';
import { QueryNotice } from '../components/catalog/Browse';
import { CollectionDetail } from '../components/collection/CollectionDetail';
import { canEditPlaylist } from '../components/playlists/canEditPlaylist';
import { PlaylistActionsMenu } from '../components/playlists/PlaylistActionsMenu';
import type { Playlist, Track } from '../types/track';
import { trackRowKey } from '../utils/trackRowKey';
import { useAuthStore } from '../store/useAuthStore';
import { usePlayerStore } from '../store/usePlayerStore';
import { toast } from 'sonner';

const FAVORITES_ID = '__favorites__';

export interface PlaylistDetailProps {
  playlistId: string;
  playlist?: Playlist;
  isFavorites?: boolean;
  name?: string;
  subtitle?: string;
  coverUrl?: string;
  image?: string;
  tracks?: Track[];
  /** Called after the playlist was deleted via the detail actions menu */
  onDeletedDetail?: (playlistId: string) => void;
}

export const PlaylistDetail: React.FC<PlaylistDetailProps> = ({
  playlistId,
  playlist,
  isFavorites,
  name,
  subtitle,
  coverUrl,
  image,
  tracks: propTracks,
  onDeletedDetail,
}) => {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const user = useAuthStore((state) => state.user);
  const token = useAuthStore((state) => state.token);
  const queryClient = useQueryClient();
  const isFav = isFavorites || playlistId === FAVORITES_ID;
  const hasPropTracks = propTracks !== undefined;
  const isPersonalized = hasPropTracks;

  const favorites = useQuery({
    queryKey: ['favorites', userId],
    queryFn: () => fetchFavorites(),
    enabled: isFav && Boolean(token && user),
    staleTime: 15000,
  });

  const list = useQuery({
    queryKey: ['playlist', playlistId, userId],
    queryFn: () => fetchPlaylistTracks(playlistId),
    enabled: !isFav && !hasPropTracks && Boolean(token && user),
    staleTime: 60000,
    refetchInterval: (query) => (query.state.data?.playlist.is_imported ? 5000 : false),
  });

  const detail = list.data;
  const previousImport = React.useRef<{ id: string; tracks: Track[] } | null>(null);
  React.useEffect(() => {
    if (!detail?.playlist.is_imported) return;
    const previous = previousImport.current;
    previousImport.current = { id: playlistId, tracks: detail.tracks };
    if (previous?.id !== playlistId) return;
    const state = usePlayerStore.getState();
    if (state.isShuffled || state.isWaveActive || state.currentTrack?.playlist_entry_id == null) return;
    const currentKey = trackRowKey(state.currentTrack);
    const current = detail.tracks.findIndex((item) => trackRowKey(item) === currentKey);
    if (current < 0 || !previous.tracks.some((item) => trackRowKey(item) === currentKey)) return;
    const known = new Set(previous.tracks.map(trackRowKey));
    const queue = [...state.queue];
    for (let index = detail.tracks.length - 1; index > current; index--) {
      const item = detail.tracks[index];
      if (known.has(trackRowKey(item))) continue;
      const next = detail.tracks[index + 1];
      const place = next
        ? queue.findIndex(
            (entry, position) =>
              position > state.currentTrackIndex && trackRowKey(entry) === trackRowKey(next),
          )
        : -1;
      if (place >= 0) queue.splice(place, 0, item);
      else if (!next) queue.push(item);
    }
    if (queue.length !== state.queue.length) usePlayerStore.setState({ queue });
  }, [detail, playlistId]);

  const request = isFav ? favorites : list;
  if (!hasPropTracks && !request.data)
    return (
      <QueryNotice
        query={request}
        error={isFav ? 'Не удалось загрузить избранное.' : 'Не удалось загрузить плейлист.'}
      />
    );
  const tracks = isFav ? (favorites.data ?? []) : (propTracks ?? detail?.tracks ?? []);
  const metaPlaylist = detail?.playlist ? { ...playlist, ...detail.playlist } : playlist;
  const resolvedName =
    name || (isFav ? 'Избранное' : metaPlaylist?.name || metaPlaylist?.title || 'Плейлист');
  const resolvedSubtitle =
    subtitle || (isFav ? 'Личная коллекция' : metaPlaylist?.is_public ? 'Публичный' : 'Личный');
  const resolvedCover =
    coverUrl ||
    (metaPlaylist?.coverArt || metaPlaylist?.cover_id ? getCoverUrl(metaPlaylist) : getCoverUrl(tracks[0]));
  const editable =
    !isFav && !isPersonalized && !!token && !!metaPlaylist && canEditPlaylist(metaPlaylist, user);

  const handleRemoveTrack = async (track: Track) => {
    const detailKey = ['playlist', playlistId, userId];
    const previous = queryClient.getQueryData<{ playlist: Playlist; tracks: Track[] }>(detailKey);

    // Optimistic: drop the row immediately
    if (previous) {
      queryClient.setQueryData(detailKey, {
        ...previous,
        tracks: previous.tracks.filter((t) => trackRowKey(t) !== trackRowKey(track)),
      });
    }

    try {
      await removeTrackFromPlaylist(playlistId, track.id, track.playlist_entry_id);
      toast.success('Трек удалён из плейлиста');
      void queryClient.invalidateQueries({ queryKey: detailKey });
      void queryClient.invalidateQueries({ queryKey: ['playlists', userId ?? null] });
    } catch (err) {
      if (previous) queryClient.setQueryData(detailKey, previous);
      toast.error((err as Error).message || 'Не удалось удалить трек из плейлиста');
    }
  };

  return (
    <CollectionDetail
      name={resolvedName}
      subtitle={resolvedSubtitle}
      coverUrl={resolvedCover}
      tracks={tracks}
      image={image}
      sourceKey={isFav ? 'favorites' : 'playlist-' + playlistId}
      emptyLabel={isFav ? 'Вы ещё ничего не добавили в избранное' : 'В этом плейлисте пока нет треков'}
      headerActions={
        editable ? (
          <PlaylistActionsMenu
            playlist={metaPlaylist}
            onChanged={(updated) => {
              void queryClient.invalidateQueries({ queryKey: ['playlists', userId ?? null] });
              void queryClient.invalidateQueries({ queryKey: ['playlist', String(updated.id)] });
            }}
            onDeleted={(deletedId) => {
              void queryClient.invalidateQueries({ queryKey: ['playlists', userId ?? null] });
              void queryClient.removeQueries({ queryKey: ['playlist', String(deletedId)] });
              onDeletedDetail?.(deletedId);
            }}
          />
        ) : undefined
      }
      canRemoveTracks={editable}
      onRemoveTrack={editable ? handleRemoveTrack : undefined}
      canReorder={editable}
      playlistId={playlistId}
    />
  );
};

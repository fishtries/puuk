import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Pencil, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { apiClient } from '../api/client';
import { fetchAlbumDetail, getCoverUrl } from '../api/tracks';
import { ShareButton } from './TrackDetail';
import type { Album, AlbumDetail as AlbumDetailDTO } from '../types/track';
import { useTrackNavigation } from '../components/common/trackContext';
import { useAlbums } from '../components/catalog/useBrowse';
import { QueryNotice } from '../components/catalog/Browse';
import { CollectionDetail } from '../components/collection/CollectionDetail';
import styles from '../components/collection/CollectionDetail.module.css';
import { useAlbumEditorStore } from '../store/useAlbumEditorStore';

interface AlbumDetailProps {
  album: Album;
  resolved?: AlbumDetailDTO;
}

function SaveAlbum({ album }: { album: Album }) {
  const id = album.share_id ?? String(album.id);
  const client = useQueryClient();
  const library = useAlbums(album.is_saved == null, false);
  const mutation = useMutation({
    mutationFn: (saved: boolean) =>
      apiClient<{ is_saved: boolean }>(`/api/albums/${id}/library`, { method: saved ? 'PUT' : 'DELETE' }),
    onSuccess: ({ is_saved }) => {
      client.setQueryData<AlbumDetailDTO>(
        ['album-tracks', id],
        (previous) => previous && { ...previous, album: { ...previous.album, is_saved } },
      );
      void client.invalidateQueries({ queryKey: ['albums'] });
      toast.success(is_saved ? 'Альбом добавлен в медиатеку' : 'Альбом удалён из медиатеки');
    },
    onError: () => toast.error('Не удалось обновить медиатеку. Попробуйте ещё раз.'),
  });
  const saved =
    mutation.data?.is_saved ??
    album.is_saved ??
    library.data?.some((item) => (item.share_id ?? String(item.id)) === id);
  return (
    <button
      type="button"
      className={styles.aux}
      disabled={mutation.isPending || library.isLoading}
      aria-pressed={!!saved}
      onClick={() => mutation.mutate(!saved)}
      title={saved ? 'Удалить из медиатеки' : 'Добавить в медиатеку'}
    >
      {saved ? <Check size={16} /> : <Plus size={16} />}
      {saved ? 'В медиатеке' : 'В медиатеку'}
    </button>
  );
}

export function AlbumDetail({ album, resolved }: AlbumDetailProps) {
  // The decimal share_id preserves the full server ID for albums outside JS's safe integer range.
  const id = album.share_id ?? String(album.id);
  const query = useQuery({
    queryKey: ['album-tracks', id],
    queryFn: () => fetchAlbumDetail(id),
    enabled: !resolved,
    staleTime: 60_000,
  });
  const { onArtist } = useTrackNavigation();
  const data = resolved ?? query.data;
  if (!data)
    return (
      <QueryNotice
        query={query}
        error="Не удалось загрузить альбом. Возможно, он был объединён или удалён."
      />
    );
  const detail = data.album;
  const name = detail.album_artist || detail.artist;
  const artists = detail.artists?.length
    ? detail.artists
    : detail.artist_id
      ? [{ id: detail.artist_id, name }]
      : undefined;
  const artistLink =
    onArtist && name && name !== 'Various Artists' ? (
      <button className={styles.artist} type="button" onClick={() => onArtist({ artist: name, artists })}>
        {name}
      </button>
    ) : (
      name
    );
  const subtitle = (
    <>
      {artistLink}
      {detail.year && (name ? ' · ' : '')}
      {detail.year}
    </>
  );
  return (
    <CollectionDetail
      numbered
      sourceKey={'album-' + id}
      name={detail.title}
      subtitle={subtitle}
      coverUrl={getCoverUrl(detail.coverArt || detail.cover_id ? detail : data.tracks[0])}
      tracks={data.tracks}
      emptyLabel="В этом альбоме пока нет треков"
      headerActions={
        <>
          <SaveAlbum key={id} album={detail} />
          <ShareButton type="album" entity={detail} iconOnly className={styles.aux} />
          <button
            type="button"
            className={styles.aux}
            aria-label="Редактировать альбом"
            title="Редактировать альбом"
            onClick={() => useAlbumEditorStore.getState().openAlbumEditor(detail)}
          >
            <Pencil size={15} />
          </button>
        </>
      }
    />
  );
}

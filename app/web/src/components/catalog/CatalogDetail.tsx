import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { fetchTracks, getCoverUrl, searchTracks } from '../../api/tracks';
import { useAuthStore } from '../../store/useAuthStore';
import { usePlayerStore } from '../../store/usePlayerStore';
import type { Album, Artist, Track } from '../../types/track';
import { ArtistDetail } from '../../views/ArtistDetail';
import { AlbumDetail } from '../../views/AlbumDetail';
import { PlaylistDetail } from '../../views/PlaylistDetail';
import { CollectionDetail } from '../collection/CollectionDetail';
import { QueryNotice } from './Browse';
import { genreQuery, type CatalogItem } from './catalogItems';
import styles from '../collection/CollectionDetail.module.css';

type Open = (item: CatalogItem) => void;
type ItemOf<K extends CatalogItem['kind']> = Extract<CatalogItem, { kind: K }>;

function Mix({ item, tracks, loading }: { item: CatalogItem; tracks: Track[]; loading?: boolean }) {
  return (
    <CollectionDetail
      name={item.name}
      sourceKey={item.key}
      subtitle={item.subtitle}
      image={item.image}
      coverUrl={item.coverUrl || getCoverUrl(tracks[0])}
      tracks={tracks}
      isLoading={loading}
      emptyLabel={
        item.kind === 'history' ? 'Здесь появятся прослушанные треки' : 'В подборке пока нет треков'
      }
    />
  );
}

function GenreDetail({ item }: { item: ItemOf<'genre'> }) {
  const query = useQuery(genreQuery(item.genre));
  if (!query.data) return <QueryNotice query={query} error="Не удалось загрузить микс." />;
  return <Mix item={item} tracks={query.data} />;
}

type ArtistData = { artist: Artist; popular_tracks: Track[]; albums: Album[] };
async function loadArtist(artist: Artist, signal: AbortSignal): Promise<ArtistData> {
  let id = artist.id;
  if (!id) {
    const matches = await searchTracks(artist.name);
    const byName = (a: { name: string }) => a.name.toLowerCase() === artist.name.toLowerCase();
    id = matches.artists.find(byName)?.id;
    if (!id)
      return {
        artist,
        popular_tracks: matches.tracks.filter((t) => t.artists?.some(byName) || t.artist === artist.name),
        albums: matches.albums.filter((a) => (a.album_artist || a.artist) === artist.name),
      };
  }
  return apiClient<ArtistData>('/api/artists/' + encodeURIComponent(id), { signal });
}
function ArtistPage({ item, open }: { item: ItemOf<'artist'>; open: Open }) {
  const userId = useAuthStore((s) => s.user?.id);
  const query = useQuery({
    queryKey: ['artist', item.key, userId],
    queryFn: ({ signal }) => loadArtist(item.artist, signal),
    staleTime: 60_000,
  });
  if (!query.data) return <QueryNotice query={query} error="Не удалось открыть исполнителя." />;
  const { artist, albums, popular_tracks: tracks } = query.data;
  return (
    <ArtistDetail artist={artist} albums={albums} tracks={tracks} open={open} coverUrl={item.coverUrl} />
  );
}

function History({ item }: { item: CatalogItem }) {
  const tracks = usePlayerStore((s) => s.recentlyPlayed);
  const loading = usePlayerStore((s) => s.isHistoryLoading);
  return <Mix item={item} tracks={tracks} loading={loading} />;
}
const PAGE_SIZE = 100;
function Tracks({ item }: { item: CatalogItem }) {
  const userId = useAuthStore((s) => s.user?.id);
  const query = useInfiniteQuery({
    queryKey: ['tracks', userId],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => fetchTracks({ limit: PAGE_SIZE, offset: pageParam }),
    getNextPageParam: (rows, _pages, offset) =>
      rows.length === PAGE_SIZE ? offset + rows.length : undefined,
    staleTime: 30000,
  });
  if (!query.data) return <QueryNotice query={query} error="Не удалось загрузить треки." />;
  const tracks = query.data.pages.flat();
  return (
    <CollectionDetail sourceKey={item.key} name={item.name} tracks={tracks} coverUrl={getCoverUrl(tracks[0])}>
      {query.hasNextPage && (
        <button
          type="button"
          className={styles.more}
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchNextPageError
            ? 'Попробовать снова'
            : query.isFetchingNextPage
              ? 'Загрузка…'
              : 'Показать ещё'}
        </button>
      )}
    </CollectionDetail>
  );
}

function Content({ item, open, back }: { item: CatalogItem; open: Open; back: () => void }) {
  switch (item.kind) {
    case 'album':
      return <AlbumDetail album={item.album} />;
    case 'playlist':
      return (
        <PlaylistDetail
          playlist={item.playlist}
          playlistId={String(item.playlist.id)}
          onDeletedDetail={back}
        />
      );
    case 'favorites':
      return <PlaylistDetail playlistId="__favorites__" image={item.image} isFavorites />;
    case 'artist':
      return <ArtistPage item={item} open={open} />;
    case 'tracks':
      return <Tracks item={item} />;
    case 'history':
      return <History item={item} />;
    case 'genre':
      return <GenreDetail item={item} />;
    case 'mix':
      return <Mix item={item} tracks={item.tracks} />;
  }
}

export function CatalogDetail(props: { item: CatalogItem; open: Open; back: () => void }) {
  return (
    <article className={styles.page} aria-label={props.item.name}>
      <Content {...props} />
    </article>
  );
}

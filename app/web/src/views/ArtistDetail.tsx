import type { Album, Artist, Track } from '../types/track';
import type { ArtistSummaryDTO } from '../api/share';
import { getCoverUrl } from '../api/tracks';
import { useShareNavigationStore } from '../store/useShareNavigationStore';
import { SHARE_LINKS_ENABLED, entityShareId } from '../utils/shareLinks';
import { CatalogGrid } from '../components/catalog/Browse';
import { albumItem, type CatalogItem } from '../components/catalog/catalogItems';
import { CollectionDetail } from '../components/collection/CollectionDetail';
import styles from '../components/collection/CollectionDetail.module.css';
import { ShareButton } from './TrackDetail';

function openSharedAlbum(item: CatalogItem) {
  if (item.kind !== 'album') return;
  const id = entityShareId('album', item.album);
  if (id) useShareNavigationStore.getState().navigateToTarget({ type: 'album', id });
}

interface ArtistDetailProps {
  artist: ArtistSummaryDTO | Artist;
  tracks: Track[];
  albums: Album[];
  open?: (item: CatalogItem) => void;
  coverUrl?: string;
}

export function ArtistDetail({
  artist,
  tracks,
  albums,
  coverUrl,
  open = openSharedAlbum,
}: ArtistDetailProps) {
  const artwork =
    artist.artwork_url ||
    ('artwork' in artist && artist.artwork) ||
    coverUrl ||
    getCoverUrl(artist.coverArt) ||
    getCoverUrl(tracks[0]);
  return (
    <CollectionDetail
      sourceKey={'artist-' + (artist.share_id || artist.id || artist.name)}
      name={artist.name}
      tracks={tracks}
      subtitle="Популярные треки"
      coverUrl={artwork}
      emptyLabel="Пока нет треков"
      headerActions={
        SHARE_LINKS_ENABLED && <ShareButton type="artist" entity={artist} className={styles.aux} />
      }
    >
      {albums.length > 0 && (
        <section className={styles.albums}>
          <h2>Альбомы</h2>
          <CatalogGrid items={albums.map(albumItem)} open={open} />
        </section>
      )}
    </CollectionDetail>
  );
}

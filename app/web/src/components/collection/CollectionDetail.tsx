import { useMemo, type ReactNode } from 'react';
import { Play, Pause, Shuffle, Music2, Loader2, Trash2 } from 'lucide-react';
import { shuffledTracks } from '../../store/queueOrder';
import { usePlayerStore } from '../../store/usePlayerStore';
import type { Track } from '../../types/track';
import { SortableTracklist } from '../playlists/SortableTracklist';
import { TrackCard, type TrackAction } from '../common/TrackCard';
import { AuthorizedImage } from '../common/AuthorizedImage';
import { pluralTracksCount } from '../home/islands/genrePlaylistUtils';
import styles from './CollectionDetail.module.css';

interface TracklistProps {
  tracks: Track[];
  sourceKey?: string;
  isLoading?: boolean;
  emptyLabel?: string;
  numbered?: boolean;
  getActions?: (track: Track) => TrackAction[];
}

export function Tracklist({
  tracks,
  sourceKey,
  isLoading,
  emptyLabel = 'Пусто',
  numbered,
  getActions,
}: TracklistProps) {
  const play = (track: Track, index: number) => {
    const player = usePlayerStore.getState();
    void player.playTrack(track, tracks, 'collection', index, sourceKey);
  };

  if (isLoading)
    return (
      <div className={styles.tracklistState} role="status">
        <Loader2 size={16} className={styles.spinner} />
        Загрузка треков…
      </div>
    );
  if (!tracks.length)
    return (
      <div className={styles.tracklistState}>
        <Music2 size={18} />
        {emptyLabel}
      </div>
    );

  return (
    <ol className={styles.tracklist}>
      {tracks.map((track, index) => (
        <li key={track.playlist_entry_id ?? `${track.id}-${index}`}>
          <TrackCard
            track={track}
            number={numbered ? track.track_number?.toString().split('/')[0] || index + 1 : undefined}
            onPlay={() => play(track, index)}
            extraActions={getActions?.(track)}
            showDuration
          />
        </li>
      ))}
    </ol>
  );
}

export interface CollectionDetailProps extends TracklistProps {
  name: string;
  subtitle?: ReactNode;
  coverUrl?: string;
  image?: string;
  headerActions?: ReactNode;
  canRemoveTracks?: boolean;
  onRemoveTrack?: (track: Track) => void;
  canReorder?: boolean;
  playlistId?: string;
  children?: ReactNode;
}

export function CollectionDetail({
  name,
  numbered,
  subtitle,
  coverUrl,
  image,
  tracks,
  isLoading,
  emptyLabel,
  sourceKey,
  headerActions,
  canRemoveTracks,
  onRemoveTrack,
  canReorder,
  playlistId,
  children,
}: CollectionDetailProps) {
  const active = usePlayerStore((s) => !!sourceKey && s.sourceKey === sourceKey && !!s.currentTrack);
  const playing = usePlayerStore((s) => active && s.status === 'playing');
  const totalDuration = useMemo(() => {
    const minutes = Math.round(tracks.reduce((acc, t) => acc + (t.duration || 0), 0) / 60);
    if (!minutes) return null;
    const hours = Math.floor(minutes / 60);
    return hours > 0 ? `${hours} ч ${minutes % 60} мин` : `${minutes} мин`;
  }, [tracks]);

  function play(shuffle: boolean) {
    const player = usePlayerStore.getState();
    if (!tracks.length) return;
    if (!shuffle && active) return player.togglePlay();
    const order = shuffle ? shuffledTracks(tracks) : tracks;
    void player.playTrack(order[0], order, 'collection', 0, sourceKey);
  }
  const getActions = (track: Track): TrackAction[] =>
    canRemoveTracks && onRemoveTrack
      ? [{ label: 'Удалить из плейлиста', icon: <Trash2 size={17} />, run: () => onRemoveTrack(track) }]
      : [];
  const art = image ? (
    <img src={image} alt="" />
  ) : coverUrl ? (
    <AuthorizedImage src={coverUrl} alt="" />
  ) : null;
  const Icon = playing ? Pause : Play;
  return (
    <div className={styles.detailStage}>
      <aside className={styles.detailRail}>
        <div className={styles.cover} aria-hidden>
          <Music2 size={52} />
          {art && (
            <>
              <div className={styles.glow}>{art}</div>
              {art}
            </>
          )}
        </div>
        <h1 title={name}>{name}</h1>
        {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
        {!isLoading && (
          <p className={styles.meta}>
            {[pluralTracksCount(tracks.length), totalDuration].filter(Boolean).join(' · ')}
          </p>
        )}
        <div className={styles.transport}>
          <button type="button" onClick={() => play(false)} disabled={!tracks.length}>
            <Icon size={16} fill="currentColor" />
            {playing ? 'Пауза' : 'Играть'}
          </button>
          <button
            type="button"
            onClick={() => play(true)}
            disabled={tracks.length < 2}
            title="Перемешать"
            aria-label="Перемешать"
          >
            <Shuffle size={18} />
          </button>
        </div>
        {headerActions && <div className={styles.actions}>{headerActions}</div>}
      </aside>
      <section className={styles.list} aria-label="Треки">
        <h2>треки</h2>
        {canReorder && playlistId && !isLoading ? (
          <SortableTracklist tracks={tracks} playlistId={playlistId} getActions={getActions} />
        ) : (
          <Tracklist
            numbered={numbered}
            sourceKey={sourceKey}
            tracks={tracks}
            isLoading={isLoading}
            emptyLabel={emptyLabel}
            getActions={getActions}
          />
        )}
        {children}
      </section>
    </div>
  );
}

import { useRef } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { Music2 } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { usePlayerStore } from '../../store/usePlayerStore';
import { useAuthStore } from '../../store/useAuthStore';
import { getCoverUrl, fetchPlaylists, addTrackToPlaylist } from '../../api/tracks';
import type { Track } from '../../types/track';
import { canEditPlaylist } from '../playlists/canEditPlaylist';
import { AuthorizedImage } from '../common/AuthorizedImage';
import { useTrackFavorites } from '../common/trackContext';
import { DockActionsMenu } from './DockActionsMenu';
import { DockLikeMenu } from './DockLikeMenu';
import styles from './ApplePlayerDeck.module.css';

export interface PlayerTrackProps {
  onAddToPlaylist: (track: Track) => void;
}

const transition = { type: 'spring', stiffness: 380, damping: 38 } as const;

export function PlayingTrack({ full = false, onAddToPlaylist }: PlayerTrackProps & { full?: boolean }) {
  const track = usePlayerStore((s) => s.currentTrack);
  const setFull = usePlayerStore((s) => s.setIsFullscreen);
  const toggleLike = usePlayerStore((s) => s.toggleLike);
  const favorites = useTrackFavorites();
  const user = useAuthStore((s) => s.user);
  const userId = user?.id;
  const menu = useRef<HTMLButtonElement>(null);
  const reduced = useReducedMotion();
  const cover = getCoverUrl(track);
  const liked = track ? (favorites?.has(track.id) ?? Boolean(track.is_liked)) : false;
  const playlists = useQuery({
    queryKey: ['playlists', userId],
    queryFn: fetchPlaylists,
    select: (lists) => lists.filter((list) => canEditPlaylist(list, user)),
    enabled: userId != null && liked,
    staleTime: 30000,
  });

  return (
    <div
      className={styles.song}
      data-expanded={full}
      onContextMenu={(e) => {
        if (!menu.current || (e.target as HTMLElement).closest('[popover]')) return;
        e.preventDefault();
        menu.current.click();
      }}
      onKeyDown={(e) => {
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          e.preventDefault();
          menu.current?.click();
        }
      }}
    >
      <button
        type="button"
        data-player-toggle={full ? undefined : true}
        aria-label={full ? 'Свернуть обложку' : track ? 'Открыть плеер · ' + track.title : 'Трек не выбран'}
        className={styles.art}
        disabled={!track && !full}
        onClick={() => setFull(!full)}
      >
        <motion.span
          layoutId={!reduced && track ? 'playing-art-' + track.id : undefined}
          transition={transition}
          className={styles.sleeve}
        >
          <Music2 size={full ? 64 : 22} aria-hidden />
          {cover && <AuthorizedImage key={cover} src={cover} alt="" draggable={false} />}
        </motion.span>
      </button>
      <button type="button" className={styles.meta} disabled={!track && !full} onClick={() => setFull(!full)}>
        <b title={track?.title}>{track?.title || 'Выберите трек'}</b>
        <small title={track?.artist}>{track?.artist || 'Puuk'}</small>
      </button>
      {track && (
        <div className={styles.actions} key={track.id} role="group" aria-label="Действия с треком">
          <DockLikeMenu
            isLiked={liked}
            onLike={() => toggleLike(track.id, liked, track)}
            playlists={playlists.data ?? []}
            isPlaylistsLoading={playlists.isPending}
            isPlaylistsError={playlists.isError}
            onAddToPlaylist={(item) => addTrackToPlaylist(item.id, track.id)}
          />
          <DockActionsMenu anchor={menu} track={track} onAddToPlaylist={() => onAddToPlaylist(track)} />
        </div>
      )}
    </div>
  );
}

export function ApplePlayerDeck(props: PlayerTrackProps) {
  const panel = usePlayerStore((s) => s.isRightPanelOpen);
  const reduced = useReducedMotion();
  return (
    <motion.div className={styles.artwork} data-panel={panel} layout={!reduced} transition={transition}>
      <PlayingTrack {...props} full />
    </motion.div>
  );
}

import { useState } from 'react';
import { Heart, Loader2, HeartCrack } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import type { Playlist } from '../../types/track';
import { toast } from 'sonner';
import { DockMenu } from './DockMenu';
import styles from './DockActionsMenu.module.css';

interface DockLikeMenuProps {
  isLiked: boolean;
  onLike: () => void;
  playlists: Playlist[];
  isPlaylistsLoading: boolean;
  isPlaylistsError: boolean;
  onAddToPlaylist: (playlist: Playlist) => Promise<'added' | 'already_exists'>;
}

export function DockLikeMenu({
  isLiked,
  onLike,
  playlists,
  isPlaylistsLoading,
  isPlaylistsError,
  onAddToPlaylist,
}: DockLikeMenuProps) {
  const [pendingId, setPendingId] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const handleSelectPlaylist = async (playlist: Playlist) => {
    if (pendingId) return;
    setPendingId(playlist.id);
    try {
      const status = await onAddToPlaylist(playlist);
      if (status === 'already_exists') {
        toast.info('Трек уже есть в этом плейлисте');
      } else {
        toast.success(`Добавлено в «${playlist.name || playlist.title}»`);
      }
      void queryClient.invalidateQueries({ queryKey: ['playlist', String(playlist.id)] });
      void queryClient.invalidateQueries({ queryKey: ['playlists'] });
    } catch (err) {
      toast.error((err as Error).message || 'Не удалось добавить трек в плейлист');
    } finally {
      setPendingId(null);
    }
  };

  return (
    <DockMenu
      title={isLiked ? 'В избранном — плейлисты' : 'В избранное'}
      label={isLiked ? 'В избранном, открыть плейлисты' : 'В избранное'}
      menuLabel="Добавить в плейлист"
      icon={<Heart size={18} fill={isLiked ? 'currentColor' : 'none'} />}
      pressed={isLiked}
      onPress={isLiked ? undefined : onLike}
    >
      <button type="button" role="menuitem" className={styles.menuItem} onClick={onLike}>
        <HeartCrack size={18} />
        Убрать из избранного
      </button>
      <div className={styles.menuHeader}>Добавить в плейлист</div>
      {isPlaylistsLoading || isPlaylistsError || !playlists.length ? (
        <div className={styles.menuHeader} role="status">
          {isPlaylistsLoading
            ? 'Загрузка…'
            : isPlaylistsError
              ? 'Не удалось загрузить плейлисты'
              : 'Нет плейлистов'}
        </div>
      ) : (
        playlists.map((playlist) => (
          <button
            key={playlist.id}
            type="button"
            role="menuitem"
            className={styles.menuItem}
            disabled={pendingId !== null}
            onClick={() => handleSelectPlaylist(playlist)}
          >
            <span>{playlist.name || playlist.title || 'Плейлист'}</span>
            {pendingId === playlist.id && <Loader2 size={15} />}
          </button>
        ))
      )}
    </DockMenu>
  );
}

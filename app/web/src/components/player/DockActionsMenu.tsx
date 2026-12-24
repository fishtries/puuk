import {
  Disc3,
  ListMusic,
  Tag,
  ListPlus,
  MoreHorizontal,
  Share2,
  Music2,
  Flag,
  UserRound,
  RefreshCw,
} from 'lucide-react';
import { toast } from 'sonner';
import type { Track } from '../../types/track';
import { requestRecordingReview } from '../../api/tracks';
import { SHARE_LINKS_ENABLED, entityShareId, shareEntityUrl } from '../../utils/shareLinks';
import { useShareNavigationStore } from '../../store/useShareNavigationStore';
import { useTagEditorStore } from '../../store/useTagEditorStore';
import { usePlayerStore } from '../../store/usePlayerStore';
import { hasLyricsContent } from '../../store/playerStoreHelpers';
import { useTrackNavigation } from '../common/trackContext';
import { DockMenu } from './DockMenu';
import styles from './DockActionsMenu.module.css';

interface DockActionsMenuProps {
  anchor: React.RefObject<HTMLButtonElement | null>;
  track: Track;
  onAddToPlaylist: () => void;
}

async function requestReview(track: Track) {
  if (!track.audio_revision) return;
  try {
    const status = await requestRecordingReview(track.id, track.audio_revision);
    const messages: Record<string, string> = {
      queued: 'Трек отправлен на проверку',
      running: 'Проверка трека уже идёт',
      confirmed: 'Версия трека подтверждена',
      mismatch: 'Подтвердилась другая версия',
      changed: 'Аудиофайл уже изменился',
    };
    toast.info(messages[status] ?? 'Для этого трека нет эталона для проверки');
  } catch {
    toast.error('Не удалось отправить трек на проверку');
  }
}

async function retryLyrics(track: Track) {
  await usePlayerStore.getState().fetchLyrics(track.id, true);
  const state = usePlayerStore.getState();
  if (state.currentTrack?.id !== track.id) return;
  if (hasLyricsContent(state.currentTrack, state.lyrics, state.rawLyricsText)) {
    state.setRightPanelTab('lyrics');
  } else {
    toast.info('Не удалось найти текст песни');
  }
}

export function DockActionsMenu({ anchor, track, onAddToPlaylist }: DockActionsMenuProps) {
  const { onArtist, onAlbum } = useTrackNavigation();
  const queueOpen = usePlayerStore((s) => s.isRightPanelOpen && s.rightPanelTab === 'queue');
  const togglePanel = usePlayerStore((s) => s.toggleRightPanel);
  const lookingForLyrics = usePlayerStore((s) => s.isLyricsLoading);
  const needsLyrics = usePlayerStore((s) => !s.lyrics.length);
  const id = SHARE_LINKS_ENABLED ? entityShareId('track', track) : null;

  const action = (Icon: typeof Tag, label: string, run: () => void, disabled?: boolean, active?: boolean) => (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      className={styles.menuItem}
      data-active={active}
      onClick={run}
    >
      <Icon size={18} aria-hidden />
      {label}
    </button>
  );

  return (
    <DockMenu
      anchor={anchor}
      title="Ещё действия"
      label="Дополнительные действия с треком"
      menuLabel="Действия с треком"
      icon={<MoreHorizontal size={19} />}
    >
      {action(ListPlus, 'Добавить в плейлист', onAddToPlaylist)}
      {action(ListMusic, 'Очередь', () => togglePanel('queue'), false, queueOpen)}
      {onArtist && track.artist && action(UserRound, 'Перейти к исполнителю', () => onArtist(track))}
      {onAlbum &&
        (track.album_id != null || track.album_share_id) &&
        action(Disc3, 'Перейти к альбому', () => onAlbum(track))}
      {id && (
        <>
          {action(Share2, 'Поделиться', async () => {
            const result = await shareEntityUrl({ type: 'track', id });
            if (result === 'copied') toast.success('Ссылка скопирована');
            else if (result === 'shared') toast.success('Ссылка отправлена');
            else if (result === 'failed') toast.error('Не удалось поделиться');
          })}
          {action(Music2, 'Открыть трек', () =>
            useShareNavigationStore.getState().navigateToTarget({ type: 'track', id }),
          )}
        </>
      )}
      {needsLyrics &&
        action(
          RefreshCw,
          lookingForLyrics ? 'Поиск текста…' : 'Повторить поиск текста',
          () => retryLyrics(track),
          lookingForLyrics,
        )}
      {track.audio_revision && action(Flag, 'Не та версия', () => requestReview(track))}
      {action(Tag, 'Редактировать теги', () => useTagEditorStore.getState().openTagEditor(track))}
    </DockMenu>
  );
}

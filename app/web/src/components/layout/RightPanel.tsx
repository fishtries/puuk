import { useLayoutEffect, useRef } from 'react';
import { motion } from 'framer-motion';
import { X, Music2 } from 'lucide-react';
import { getCoverUrl } from '../../api/tracks';
import { usePlayerStore } from '../../store/usePlayerStore';
import { hasLyricsContent } from '../../store/playerStoreHelpers';
import { AppleLyricsStream } from '../lyrics/AppleLyricsStream';
import { QueueList } from '../queue/QueueList';
import { AuthorizedImage } from '../common/AuthorizedImage';
import styles from './RightPanel.module.css';

export function RightPanel() {
  const full = usePlayerStore((s) => s.isFullscreen);
  const tab = usePlayerStore((s) => s.rightPanelTab);
  const select = usePlayerStore((s) => s.setRightPanelTab);
  const current = usePlayerStore((s) => s.currentTrack);
  const lyrics = usePlayerStore((s) => s.lyrics);
  const text = usePlayerStore((s) => s.rawLyricsText);
  const hasLyrics = hasLyricsContent(current, lyrics, text);
  const close = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const prior = document.activeElement;
    const panel = close.current?.closest('aside');
    close.current?.focus({ preventScroll: true });
    return () => {
      if (panel?.contains(document.activeElement) && prior instanceof HTMLElement && prior.isConnected)
        prior.focus({ preventScroll: true });
    };
  }, []);

  return (
    <motion.aside
      className={styles.panel}
      aria-label="Очередь и текст"
      initial={{ x: 32, opacity: 0 }}
      animate={{ x: 0, opacity: 1 }}
      transition={{ duration: 0.22, ease: [0.32, 0.72, 0, 1] }}
    >
      <div className={styles.heading}>
        <div className={styles.tabs} role="group" aria-label="Содержимое панели">
          <button type="button" aria-pressed={tab === 'queue'} onClick={() => select('queue')}>
            Очередь
          </button>
          <button
            type="button"
            aria-pressed={tab === 'lyrics'}
            disabled={!hasLyrics}
            title={hasLyrics ? 'Текст песни' : 'Нет текста для этого трека'}
            onClick={() => select('lyrics')}
          >
            Текст
          </button>
        </div>
        <button
          type="button"
          ref={close}
          className={styles.close}
          aria-label="Закрыть панель"
          title="Закрыть (Esc)"
          onClick={() => usePlayerStore.getState().setIsRightPanelOpen(false)}
        >
          <X size={18} />
        </button>
      </div>
      {current && !full && (
        <button
          type="button"
          title="Развернуть плеер"
          className={styles.song}
          onClick={() => usePlayerStore.getState().setIsFullscreen(true)}
        >
          <span className={styles.cover}>
            <Music2 size={20} />
            <AuthorizedImage src={getCoverUrl(current)} alt="" />
          </span>
          <span className={styles.copy}>
            <b>{current.title}</b>
            <small>{current.artist}</small>
          </span>
        </button>
      )}
      {tab === 'queue' ? (
        <QueueList />
      ) : !lyrics.length && text ? (
        <p className={styles.plain} tabIndex={0}>
          {text}
        </p>
      ) : (
        <AppleLyricsStream key={current?.id} variant={full ? 'fullscreen' : 'peek'} />
      )}
    </motion.aside>
  );
}

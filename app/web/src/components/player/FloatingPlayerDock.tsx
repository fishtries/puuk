import { useRef, useState } from 'react';
import {
  ChevronDown,
  ListMusic,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Repeat,
  Repeat1,
  RotateCcw,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { usePlayerStore } from '../../store/usePlayerStore';
import { hasLyricsContent } from '../../store/playerStoreHelpers';
import { PlayingTrack, type PlayerTrackProps } from './ApplePlayerDeck';
import styles from './FloatingPlayerDock.module.css';

function clock(value: number) {
  const seconds = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function ElapsedTime() {
  const elapsed = usePlayerStore((s) => Math.floor(s.currentTime));
  return <time>{clock(elapsed)}</time>;
}

function Seek({ duration }: { duration: number }) {
  const currentTime = usePlayerStore((s) => s.currentTime);
  const seek = usePlayerStore((s) => s.seek);
  const [hover, setHover] = useState<number | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const dragging = useRef(false);
  const value = Math.min(duration, Math.max(0, preview ?? currentTime));
  const progress = duration ? value / duration : 0;
  const marker = preview === null ? hover : progress;

  function stopDrag() {
    dragging.current = false;
    setPreview(null);
    setHover(null);
  }

  return (
    <div className={styles.timeline}>
      <span className={styles.trackBase}>
        <span style={{ width: progress * 100 + '%' }} />
      </span>
      <input
        type="range"
        aria-label="Позиция"
        aria-valuetext={`${clock(value)} из ${clock(duration)}`}
        min={0}
        max={duration}
        step={0.01}
        value={value}
        disabled={!duration}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragging.current = true;
        }}
        onPointerMove={(e) => {
          if (e.pointerType === 'touch') return;
          const { x, width } = e.currentTarget.getBoundingClientRect();
          setHover(Math.max(0, Math.min(1, (e.clientX - x) / width)));
        }}
        onPointerLeave={() => setHover(null)}
        onPointerCancel={stopDrag}
        onLostPointerCapture={stopDrag}
        onPointerUp={(e) => {
          // Position the stream once, after the drag, even if its ticket needs refreshing.
          if (dragging.current && e.isPrimary && preview !== null) seek(preview);
          stopDrag();
        }}
        onChange={(e) => {
          if (dragging.current) setPreview(e.currentTarget.valueAsNumber);
          else seek(e.currentTarget.valueAsNumber);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            seek(value + (e.key === 'ArrowLeft' ? -5 : 5));
          }
        }}
      />
      {marker !== null && duration > 0 && (
        <span
          aria-hidden
          className={styles.seekTime}
          style={{ left: `clamp(34px, ${marker * 100}%, 100% - 34px)` }}
        >
          {clock(marker * duration)}
        </span>
      )}
    </div>
  );
}

function Transport() {
  const status = usePlayerStore((s) => s.status);
  const trackId = usePlayerStore((s) => s.currentTrack?.id);
  const duration = usePlayerStore((s) => s.duration);
  const shuffled = usePlayerStore((s) => s.isShuffled);
  const canShuffle = usePlayerStore((s) => s.isShuffled || s.queue.length > s.currentTrackIndex + 2);
  const repeat = usePlayerStore((s) => s.repeatMode);
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle);
  const previous = usePlayerStore((s) => s.previousTrack);
  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const next = usePlayerStore((s) => s.nextTrack);
  const setRepeat = usePlayerStore((s) => s.setRepeatMode);
  const canPause = status === 'playing' || status === 'loading';
  const MainIcon = canPause ? Pause : status === 'error' ? RotateCcw : Play;
  const RepeatIcon = repeat === 'one' ? Repeat1 : Repeat;
  const toggleLabel = canPause ? 'Пауза' : status === 'error' ? 'Повторить воспроизведение' : 'Воспроизвести';
  const repeatLabel = { off: 'Повтор выключен', all: 'Повтор всей очереди', one: 'Повтор трека' }[repeat];

  return (
    <div className={styles.transport}>
      <ElapsedTime />
      <div className={styles.controls} role="group" aria-label="Воспроизведение">
        <button
          type="button"
          className={styles.icon}
          aria-label="Перемешать очередь"
          title="Перемешать очередь"
          aria-pressed={shuffled}
          disabled={!canShuffle}
          onClick={toggleShuffle}
        >
          <Shuffle size={19} />
        </button>
        <button
          type="button"
          className={`${styles.icon} ${styles.previous}`}
          onClick={previous}
          aria-label="Предыдущий трек"
          title="Предыдущий трек"
          disabled={!trackId}
        >
          <SkipBack size={23} fill="currentColor" />
        </button>
        <button
          type="button"
          className={`${styles.icon} ${styles.play}`}
          aria-label={toggleLabel}
          title={toggleLabel + ' (Пробел)'}
          aria-busy={status === 'loading'}
          onClick={togglePlay}
        >
          <MainIcon size={23} fill={status === 'error' ? 'none' : 'currentColor'} />
        </button>
        <button
          type="button"
          className={styles.icon}
          onClick={next}
          aria-label="Следующий трек"
          title="Следующий трек"
          disabled={!trackId}
        >
          <SkipForward size={23} fill="currentColor" />
        </button>
        <button
          type="button"
          className={styles.icon}
          aria-label={repeatLabel}
          title={repeatLabel}
          aria-pressed={repeat !== 'off'}
          onClick={() => setRepeat(repeat === 'off' ? 'all' : repeat === 'all' ? 'one' : 'off')}
        >
          <RepeatIcon size={19} />
        </button>
      </div>
      <Seek key={trackId} duration={trackId && duration > 0 && Number.isFinite(duration) ? duration : 0} />
      <time>{clock(duration)}</time>
    </div>
  );
}

function Volume() {
  const volume = usePlayerStore((s) => s.volume);
  const muted = usePlayerStore((s) => s.isMuted);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);
  const audible = muted ? 0 : volume;
  const VolumeIcon = !audible ? VolumeX : audible < 0.5 ? Volume1 : Volume2;
  const label = audible ? 'Выключить звук' : 'Включить звук';

  return (
    <div className={styles.volume}>
      <button
        type="button"
        className={styles.icon}
        onClick={volume ? toggleMute : () => setVolume(0.5)}
        title={label + ' (M)'}
        aria-label={label}
      >
        <VolumeIcon size={20} />
      </button>
      <input
        type="range"
        className={styles.range}
        min={0}
        max={1}
        step={0.01}
        value={audible}
        onChange={(e) => setVolume(e.currentTarget.valueAsNumber)}
        aria-label="Громкость"
        aria-valuetext={Math.round(audible * 100) + '%'}
        style={{ '--amount': audible * 100 + '%' } as React.CSSProperties}
      />
    </div>
  );
}

type FloatingPlayerDockProps = PlayerTrackProps & { onSpeed: () => void };

export function FloatingPlayerDock({ onAddToPlaylist, onSpeed }: FloatingPlayerDockProps) {
  const full = usePlayerStore((s) => s.isFullscreen);
  const setFull = usePlayerStore((s) => s.setIsFullscreen);
  const showPanel = usePlayerStore((s) => s.toggleRightPanel);
  const panel = usePlayerStore((s) => (s.isRightPanelOpen ? s.rightPanelTab : null));
  const speed = usePlayerStore((s) => s.playbackRate);
  const hasTrack = usePlayerStore((s) => Boolean(s.currentTrack));
  const hasLyrics = usePlayerStore((s) => hasLyricsContent(s.currentTrack, s.lyrics, s.rawLyricsText));
  const loading = usePlayerStore((s) => s.isLyricsLoading);
  const expandLabel = full ? 'Свернуть плеер' : 'Развернуть плеер';
  const ExpandIcon = full ? Minimize2 : Maximize2;

  return (
    <footer className={styles.dock} aria-label="Панель воспроизведения">
      {full ? (
        <button type="button" data-player-shrink className={styles.shrink} onClick={() => setFull(false)}>
          <ChevronDown size={20} />
          Свернуть
        </button>
      ) : (
        <PlayingTrack onAddToPlaylist={onAddToPlaylist} />
      )}
      <Transport />
      <div className={styles.tools}>
        <div className={styles.controls} role="group" aria-label="Скорость, текст и очередь">
          <button
            type="button"
            className={`${styles.icon} ${styles.speed}`}
            onClick={onSpeed}
            aria-label="Скорость воспроизведения"
            title="Скорость воспроизведения"
            aria-haspopup="dialog"
            aria-pressed={speed !== 1}
            disabled={!hasTrack}
          >
            {speed}×
          </button>
          <button
            type="button"
            className={`${styles.icon} ${styles.lyrics}`}
            onClick={() => showPanel('lyrics')}
            aria-label="Текст песни"
            aria-pressed={panel === 'lyrics'}
            disabled={!hasLyrics}
            title={hasLyrics ? 'Текст песни (L)' : loading ? 'Загрузка текста' : 'Текст песни отсутствует'}
          >
            Aa
          </button>
          <button
            type="button"
            className={styles.icon}
            aria-label="Очередь"
            title="Очередь (Q)"
            aria-pressed={panel === 'queue'}
            onClick={() => showPanel('queue')}
          >
            <ListMusic size={22} />
          </button>
        </div>
        <Volume />
        <button
          type="button"
          className={`${styles.icon} ${styles.maximize}`}
          onClick={() => setFull(!full)}
          aria-label={expandLabel}
          title={expandLabel + ' (F)'}
          disabled={!full && !hasTrack}
        >
          <ExpandIcon size={19} />
        </button>
      </div>
    </footer>
  );
}

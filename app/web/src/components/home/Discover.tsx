import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import { ChevronLeft, ChevronRight, LoaderCircle, Pause, Play, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Aurora } from '../../../preview/Aurora';
import { useGenres } from '../../api/genreMixes';
import { fetchPersonalizedRecommendations } from '../../api/recommendations';
import { fetchTracks } from '../../api/tracks';
import { useAuthStore } from '../../store/useAuthStore';
import { usePlayerStore } from '../../store/usePlayerStore';
import type { Track } from '../../types/track';
import { QueryNotice } from '../catalog/Browse';
import { CatalogTile } from '../catalog/CatalogTile';
import { historyItem, playItem, tracksItem, type CatalogItem } from '../catalog/catalogItems';
import { TrackCard } from '../common/TrackCard';
import { availableMoods, discoverMixes, personalStill } from './mixes';
import styles from './Discover.module.css';

interface DiscoverProps {
  split: boolean;
  open: (item: CatalogItem) => void;
}

function Wave({ genres }: { genres: ReturnType<typeof useGenres> }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [launching, setLaunching] = useState<string | null>(null);
  const reduceMotion = useReducedMotion();
  const moods = availableMoods(genres.data?.families ?? []);
  const mood = moods.find(({ id }) => id === selectedId);
  const key = mood?.item.key ?? 'wave';
  const active = usePlayerStore((state) => state.sourceKey === key);
  const status = usePlayerStore((state) => state.status);
  const playing = active && status === 'playing';
  const pending = launching === key;
  const loading = pending || (active && status === 'loading');
  const label = mood?.genre.name_en ?? 'your mix';

  async function launch(renew = false) {
    const player = usePlayerStore.getState();
    if (active && !renew) return player.togglePlay();
    setLaunching(key);
    try {
      if (mood) {
        await playItem(mood.item, renew);
      } else {
        const started = await player.startWave();
        if (!started && usePlayerStore.getState().currentTrack?.id === player.currentTrack?.id) {
          toast.error('Не удалось собрать микс. Попробуйте ещё раз.');
        }
      }
    } finally {
      setLaunching((current) => (current === key ? null : current));
    }
  }

  return (
    <>
      <div className={styles.wave}>
        <div
          className={styles.waveLight}
          style={{ backgroundImage: 'url(' + (mood?.still ?? personalStill) + ')' }}
        >
          <Aurora slot={mood?.slot ?? 0} playing={playing} loading={loading} />
        </div>
        <button
          type="button"
          className={styles.launch}
          onClick={() => void launch()}
          aria-label={(playing ? 'Пауза' : 'Слушать') + ' · ' + label}
          aria-busy={loading}
          disabled={pending && !active}
        >
          <span className={styles.waveTitle} lang="en">
            your mix
          </span>
          <motion.span
            className={styles.waveCaption}
            key={key}
            initial={reduceMotion ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
          >
            {mood?.item.name ?? 'на основе твоих вкусов'}
          </motion.span>
          <span className={styles.wavePlay} aria-hidden>
            {loading ? (
              <LoaderCircle className={styles.spinner} />
            ) : playing ? (
              <Pause fill="currentColor" />
            ) : (
              <Play className={styles.playIcon} fill="currentColor" />
            )}
          </span>
        </button>
        {active && (
          <button
            type="button"
            aria-label="Собрать новый микс"
            title="Собрать новый микс"
            className={styles.renew}
            onClick={() => void launch(true)}
            disabled={pending}
          >
            <RefreshCw size={17} />
          </button>
        )}
      </div>
      <section className={styles.moods}>
        <div className={styles.heading}>
          <h2>выбери настроение</h2>
          {mood && (
            <button type="button" className={styles.link} onClick={() => setSelectedId(null)}>
              сбросить
            </button>
          )}
        </div>
        <QueryNotice query={genres} error="Не удалось загрузить жанры." />
        {genres.isSuccess && !moods.length && <p>Для этих жанров в каталоге пока нет треков.</p>}
        <div className={styles.moodList} data-chosen={!!mood}>
          {moods.map(({ id, genre, tint, portrait }) => (
            <button
              type="button"
              aria-pressed={mood?.id === id}
              key={id}
              style={{ '--tint': tint } as CSSProperties}
              onClick={() => setSelectedId(mood?.id === id ? null : id)}
            >
              <img src={portrait} draggable={false} alt="" />
              <span lang="en" title={genre.name_en}>
                {genre.name_en}
              </span>
            </button>
          ))}
        </div>
      </section>
    </>
  );
}

interface ShelfProps {
  title: string;
  subtitle: string;
  action?: ReactNode;
  children: ReactNode[];
  className: string;
}

function Shelf({ title, subtitle, action, children, className }: ShelfProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [limits, setLimits] = useState({ start: true, end: true });
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view) return;
    const sync = () => {
      const start = view.scrollLeft < 2;
      const end = view.scrollWidth - view.clientWidth - view.scrollLeft < 2;
      setLimits((old) => (old.start === start && old.end === end ? old : { start, end }));
    };
    const observer = new ResizeObserver(sync);
    observer.observe(view);
    if (view.firstElementChild) observer.observe(view.firstElementChild);
    sync();
    view.addEventListener('scroll', sync);
    return () => {
      observer.disconnect();
      view.removeEventListener('scroll', sync);
    };
  }, [children.length]);

  function step(direction: number) {
    const view = ref.current;
    const first = view?.firstElementChild;
    if (!first || !view) return;
    const stride = first.getBoundingClientRect().width + parseFloat(getComputedStyle(view).columnGap);
    view.scrollBy({ left: direction * Math.round(view.clientWidth / stride) * stride });
  }

  return (
    <section className={styles.shelf + ' ' + className}>
      <div className={styles.heading}>
        <div>
          <h2>{title}</h2>
          <p>{subtitle}</p>
        </div>
        <div className={styles.arrows}>
          {action}
          {!(limits.start && limits.end) && (
            <>
              <button
                type="button"
                className={styles.icon}
                aria-label={'Назад · ' + title}
                disabled={limits.start}
                onClick={() => step(-1)}
              >
                <ChevronLeft size={18} />
              </button>
              <button
                type="button"
                className={styles.icon}
                aria-label={'Вперёд · ' + title}
                disabled={limits.end}
                onClick={() => step(1)}
              >
                <ChevronRight size={18} />
              </button>
            </>
          )}
        </div>
      </div>
      <div className={styles.rail} ref={ref}>
        {children}
      </div>
    </section>
  );
}

function TrackShelf({
  tracks,
  title,
  subtitle,
  action,
}: Omit<ShelfProps, 'children' | 'className'> & { tracks: Track[] }) {
  return (
    <Shelf className={styles.pairs} title={title} subtitle={subtitle} action={action}>
      {tracks.slice(0, 8).map((track, index) => (
        <TrackCard
          key={track.id}
          track={track}
          swipe={false}
          onPlay={() => {
            const player = usePlayerStore.getState();
            void player.playTrack(track, tracks, 'collection', index);
          }}
        />
      ))}
    </Shelf>
  );
}

function ListeningHistory({ open }: Pick<DiscoverProps, 'open'>) {
  const recent = usePlayerStore((state) => state.recentlyPlayed);
  const loading = usePlayerStore((state) => state.isHistoryLoading);
  const archive = recent.slice(8).slice(-8);
  const catalog = useQuery({
    queryKey: ['tracks', 'discover'],
    queryFn: () => fetchTracks({ limit: 16 }),
    enabled: !loading && !archive.length,
    staleTime: 60_000,
  });
  const other = catalog.data?.filter((track) => !recent.some((song) => song.id === track.id)) ?? [];
  if (loading && !recent.length) return <p role="status">Загрузка истории…</p>;
  return (
    <>
      {archive.length > 0 ? (
        <TrackShelf tracks={archive} title="из архива" subtitle="давно не включал" />
      ) : other.length > 0 ? (
        <TrackShelf
          tracks={other}
          title="из каталога"
          subtitle="открой что-нибудь новое"
          action={
            <button type="button" className={styles.link} onClick={() => open(tracksItem)}>
              все треки
            </button>
          }
        />
      ) : (
        <QueryNotice query={catalog} error="Не удалось загрузить треки." />
      )}
      {recent.length > 0 && (
        <TrackShelf
          tracks={recent}
          title="недавно прослушанное"
          subtitle="включи ещё раз"
          action={
            <button type="button" className={styles.link} onClick={() => open(historyItem)}>
              вся история
            </button>
          }
        />
      )}
    </>
  );
}

export function Discover({ split, open }: DiscoverProps) {
  const userId = useAuthStore((state) => state.user?.id);
  const genres = useGenres();
  const recommendations = useQuery({
    queryKey: ['recommendations', 'youll-like-this', userId],
    queryFn: () => fetchPersonalizedRecommendations({ limit: 20, sections: 3 }),
    staleTime: 60_000,
  });
  const mixes = discoverMixes(
    recommendations.data?.sections ?? [],
    genres.data?.families ?? [],
    genres.data?.styles ?? [],
  );
  const personal = mixes.some((item) => item.kind === 'mix');
  return (
    <div className={styles.home} data-split={split}>
      <Wave genres={genres} />
      <div className={styles.feed} data-feed>
        {mixes.length > 0 && (
          <Shelf
            className={styles.curated}
            title={personal ? 'подобрано для тебя' : 'жанровые миксы'}
            subtitle={personal ? 'собрано по твоему вкусу' : 'выбери, что послушать'}
          >
            {mixes.map((item) => (
              <CatalogTile key={item.key} item={item} open={open} />
            ))}
          </Shelf>
        )}
        {(!mixes.length || recommendations.isError) && (
          <QueryNotice query={recommendations} error="Не удалось загрузить подборки." />
        )}
        <ListeningHistory open={open} />
      </div>
    </div>
  );
}

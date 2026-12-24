import { useState, type KeyboardEventHandler, type ReactNode, type RefObject } from 'react';
import type { UseInfiniteQueryResult, UseQueryResult } from '@tanstack/react-query';
import { ChevronRight, Search, X } from 'lucide-react';
import { usePlayerStore } from '../../store/usePlayerStore';
import type { Track } from '../../types/track';
import { TrackCard } from '../common/TrackCard';
import { CatalogCover, CatalogTile } from './CatalogTile';
import type { CatalogItem } from './catalogItems';
import styles from './Browse.module.css';

export interface BrowseProps {
  active: boolean;
  open: (item: CatalogItem) => void;
}

interface SearchFieldProps {
  input: RefObject<HTMLInputElement | null>;
  placeholder: string;
  value: string;
  change: (value: string) => void;
  onFocus?: () => void;
  onKeyDown: KeyboardEventHandler<HTMLInputElement>;
}

export function SearchField({ input, placeholder, value, change, onFocus, onKeyDown }: SearchFieldProps) {
  return (
    <div className={styles.searchField}>
      <Search size={19} aria-hidden />
      <input
        ref={input}
        type="search"
        autoComplete="off"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => change(e.target.value)}
        onFocus={onFocus}
        onKeyDown={onKeyDown}
      />
      {value && (
        <button
          type="button"
          className={styles.icon}
          aria-label="Очистить"
          onClick={() => {
            change('');
            input.current?.focus();
          }}
        >
          <X size={16} />
        </button>
      )}
    </div>
  );
}

export function QueryNotice({
  query,
  error,
}: {
  query: UseQueryResult | UseInfiniteQueryResult;
  error: string;
}) {
  if ('isFetchNextPageError' in query && query.isFetchNextPageError) return null;
  if (query.isError || (query.isPaused && !query.data)) {
    return (
      <p role="alert" className={styles.notice}>
        {query.isPaused ? 'Нет подключения к сети.' : error}{' '}
        <button type="button" className={styles.link} onClick={() => void query.refetch()}>
          Повторить
        </button>
      </p>
    );
  }
  if (query.isLoading)
    return (
      <p className={styles.notice} role="status">
        Загрузка…
      </p>
    );
  return null;
}

export function Shortcut({
  item,
  open,
  icon,
  subtitle,
}: Pick<BrowseProps, 'open'> & { item: CatalogItem; icon?: ReactNode; subtitle?: string }) {
  return (
    <button type="button" className={styles.shortcut} onClick={() => open(item)}>
      {icon || <CatalogCover className={styles.cover} item={item} />}
      <span className={styles.meta}>
        <b title={item.name}>{item.name}</b>
        {subtitle && <small>{subtitle}</small>}
      </span>
      <ChevronRight size={19} />
    </button>
  );
}

export function TrackMatches({
  tracks,
  remember,
  pages,
}: {
  tracks: Track[];
  remember?: () => void;
  pages?: UseInfiniteQueryResult;
}) {
  const [expanded, setExpanded] = useState(false);
  const playTrack = usePlayerStore((state) => state.playTrack);
  const visible = expanded ? tracks : tracks.slice(0, 8);
  return (
    <>
      {visible.map((track) => (
        <TrackCard
          key={track.id}
          track={track}
          showDuration
          onPlay={() => {
            remember?.();
            void playTrack(track, undefined, 'search');
          }}
        />
      ))}
      {pages?.isFetchNextPageError && (
        <p role="alert" className={styles.notice}>
          Не удалось загрузить следующие треки.
        </p>
      )}
      {(visible.length < tracks.length || pages?.hasNextPage) && (
        <button
          type="button"
          className={styles.more}
          disabled={pages?.isFetchingNextPage}
          onClick={() => (visible.length < tracks.length ? setExpanded(true) : void pages?.fetchNextPage())}
        >
          {pages?.isFetchingNextPage ? 'Загрузка…' : pages?.isFetchNextPageError ? 'Повторить' : 'Ещё треки'}
        </button>
      )}
    </>
  );
}

// Keep the initial DOM small even when a saved library contains thousands of albums.
const PAGE_SIZE = 30;

export function CatalogGrid({
  items,
  open,
  actions,
}: Pick<BrowseProps, 'open'> & { items: CatalogItem[]; actions?: (item: CatalogItem) => ReactNode }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  return (
    <>
      <div className={styles.tiles}>
        {items.slice(0, limit).map((item) => (
          <CatalogTile key={item.key} item={item} open={open}>
            {actions?.(item)}
          </CatalogTile>
        ))}
      </div>
      {limit < items.length && (
        <button type="button" className={styles.more} onClick={() => setLimit(limit + PAGE_SIZE)}>
          Показать ещё
        </button>
      )}
    </>
  );
}

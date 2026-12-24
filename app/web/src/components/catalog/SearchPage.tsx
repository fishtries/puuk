import { useState, type RefObject } from 'react';
import { Clock3, Music2 } from 'lucide-react';
import { useGenres } from '../../api/genreMixes';
import { usePlayerStore } from '../../store/usePlayerStore';
import type { Artist } from '../../types/track';
import { genreItem, genrePortrait } from '../home/mixes';
import { albumItem, artistItem, playlistItem, type CatalogItem } from './catalogItems';
import { CatalogGrid, QueryNotice, SearchField, Shortcut, TrackMatches, type BrowseProps } from './Browse';
import { normalize, useCatalogSearch, usePlaylists } from './useBrowse';
import styles from './Browse.module.css';

function ArtistMatches({ artists, open }: Pick<BrowseProps, 'open'> & { artists: Artist[] }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? artists : artists.slice(0, 4);
  return (
    <section>
      <h2>исполнители</h2>
      <div className={styles.quickLinks}>
        {visible.map((artist) => (
          <Shortcut
            key={artist.id ?? artist.name}
            item={artistItem(artist)}
            open={open}
            subtitle="исполнитель"
          />
        ))}
      </div>
      {visible.length < artists.length && (
        <button type="button" className={styles.more} onClick={() => setExpanded(true)}>
          Ещё исполнители
        </button>
      )}
    </section>
  );
}

interface ResultsProps extends BrowseProps {
  value: string;
  remember: () => void;
  search: ReturnType<typeof useCatalogSearch>;
}

function Results({ active, open, value, remember, search }: ResultsProps) {
  const { result, data, pending, tracks } = search;
  const playlists = usePlaylists(active);
  const genres = useGenres(active);
  const key = normalize(value);
  const artists = data?.artists ?? [];
  const lists = (playlists.data ?? [])
    .filter((playlist) => normalize(playlist.name || playlist.title || '').includes(key))
    .map(playlistItem);
  const mixes = [...(genres.data?.families ?? []), ...(genres.data?.styles ?? [])]
    .filter((genre) =>
      [genre.name_ru, genre.name_en, ...genre.aliases].some((name) => normalize(name).includes(key)),
    )
    .map(genreItem);
  const collections = [...(data?.albums ?? []).map(albumItem), ...lists];
  const empty =
    !pending && result.isSuccess && !artists.length && !tracks.length && !collections.length && !mixes.length;

  function select(item: CatalogItem) {
    remember();
    open(item);
  }

  return (
    <div className={styles.results}>
      {!pending && <QueryNotice query={result} error="Не удалось выполнить поиск." />}
      {(empty || playlists.isError) && (
        <QueryNotice query={playlists} error="Не удалось загрузить плейлисты." />
      )}
      {(empty || genres.isError) && <QueryNotice query={genres} error="Не удалось загрузить жанры." />}
      {artists.length > 0 && <ArtistMatches key={key} artists={artists} open={select} />}
      {tracks.length > 0 && (
        <section>
          <h2>треки</h2>
          <TrackMatches key={key} tracks={tracks} pages={result} remember={remember} />
        </section>
      )}
      {collections.length > 0 && (
        <section>
          <h2>альбомы и плейлисты</h2>
          <CatalogGrid key={key} items={collections} open={select} />
        </section>
      )}
      {mixes.length > 0 && (
        <section>
          <h2>жанровые миксы</h2>
          <CatalogGrid key={key} items={mixes} open={select} />
        </section>
      )}
      {empty && genres.isSuccess && playlists.isSuccess && (
        <p role="status" className={styles.notice}>
          Ничего не найдено. Попробуйте другое название или имя исполнителя.
        </p>
      )}
    </div>
  );
}

function GenreGrid({ active, open }: BrowseProps) {
  const genres = useGenres(active);
  return (
    <>
      <h2>жанровые миксы</h2>
      <QueryNotice query={genres} error="Не удалось загрузить жанровые миксы." />
      {genres.data?.families.length === 0 && (
        <p className={styles.notice}>В каталоге пока нет жанровых миксов.</p>
      )}
      <div className={styles.genres}>
        {genres.data?.families.map((genre) => {
          const image = genrePortrait(genre);
          return (
            <button key={genre.id} type="button" onClick={() => open(genreItem(genre))}>
              {image ? (
                <img src={image} alt="" draggable={false} />
              ) : (
                <span className={styles.genreFallback}>
                  <Music2 size={32} />
                </span>
              )}
              <b>{genre.name_ru}</b>
            </button>
          );
        })}
      </div>
    </>
  );
}

export function SearchPage({
  active,
  input,
  open,
}: BrowseProps & { input: RefObject<HTMLInputElement | null> }) {
  const [value, change] = useState('');
  const [focused, focus] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const recent = usePlayerStore((state) => state.recentlyPlayed);
  const loadingHistory = usePlayerStore((state) => state.isHistoryLoading);
  const key = normalize(value);
  const search = useCatalogSearch(value, active);

  function remember() {
    if (key)
      setHistory((previous) => [value.trim(), ...previous.filter((q) => normalize(q) !== key)].slice(0, 5));
  }

  function cancel() {
    change('');
    input.current?.blur();
    focus(false);
  }

  return (
    <section
      className={styles.browser}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) focus(false);
      }}
    >
      <div className={styles.pageTitle}>
        <h1>поиск</h1>
        <SearchField
          input={input}
          placeholder="Треки, исполнители и плейлисты"
          value={value}
          change={change}
          onFocus={() => focus(true)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              if (value) change('');
              else cancel();
            }
            if (event.key === 'Enter' && key) {
              remember();
              event.currentTarget.blur();
            }
          }}
        />
        {(value || focused) && (
          <button className={styles.link} type="button" onClick={cancel}>
            Отмена
          </button>
        )}
      </div>
      {key ? (
        <Results active={active} value={value} open={open} remember={remember} search={search} />
      ) : focused ? (
        <div className={styles.results}>
          {history.length > 0 && (
            <section>
              <div className={styles.heading}>
                <h2>недавние запросы</h2>
                <button className={styles.link} type="button" onClick={() => setHistory([])}>
                  Очистить
                </button>
              </div>
              {history.map((query) => (
                <button
                  type="button"
                  key={query}
                  className={styles.pastQuery}
                  onClick={() => {
                    change(query);
                    input.current?.focus();
                  }}
                >
                  <Clock3 size={17} />
                  {query}
                </button>
              ))}
            </section>
          )}
          <section>
            <h2>недавние треки</h2>
            {recent.length ? (
              <TrackMatches tracks={recent.slice(0, 5)} />
            ) : (
              <p className={styles.notice} role="status">
                {loadingHistory ? 'Загрузка…' : 'Здесь появятся треки, которые вы слушали.'}
              </p>
            )}
          </section>
        </div>
      ) : (
        <GenreGrid active={active} open={open} />
      )}
    </section>
  );
}

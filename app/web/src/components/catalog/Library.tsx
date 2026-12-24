import { useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowDownAZ, History, ListMusic, Plus, Upload } from 'lucide-react';
import { useAuthStore } from '../../store/useAuthStore';
import { usePlayerStore } from '../../store/usePlayerStore';
import { useTrackFavorites } from '../common/trackContext';
import { pluralTracksCount } from '../home/islands/genrePlaylistUtils';
import { canEditPlaylist } from '../playlists/canEditPlaylist';
import { PlaylistActionsMenu } from '../playlists/PlaylistActionsMenu';
import {
  albumItem,
  favoritesItem,
  historyItem,
  playlistItem,
  tracksItem,
  type CatalogItem,
} from './catalogItems';
import { CatalogGrid, QueryNotice, SearchField, Shortcut, TrackMatches, type BrowseProps } from './Browse';
import { normalize, useAlbums, useCatalogSearch, usePlaylists } from './useBrowse';
import styles from './Browse.module.css';

const filters = [
  ['all', 'Все'],
  ['playlist', 'Плейлисты'],
  ['album', 'Альбомы'],
] as const;

type Filter = (typeof filters)[number][0] | 'allAlbums';

function LibraryShortcuts({ open }: Pick<BrowseProps, 'open'>) {
  const favorites = useTrackFavorites();
  const recentCount = usePlayerStore((state) => state.recentlyPlayed.length);
  const loadingHistory = usePlayerStore((state) => state.isHistoryLoading);

  return (
    <div className={styles.shortcuts}>
      <Shortcut item={favoritesItem} open={open} subtitle={favorites && pluralTracksCount(favorites.size)} />
      <Shortcut
        item={historyItem}
        open={open}
        icon={
          <span className={styles.historyArt}>
            <History size={30} />
          </span>
        }
        subtitle={loadingHistory ? 'Загрузка…' : pluralTracksCount(recentCount)}
      />
      <Shortcut
        item={tracksItem}
        open={open}
        icon={
          <span className={styles.tracksArt}>
            <ListMusic size={30} />
          </span>
        }
      />
    </div>
  );
}

interface LibraryProps extends BrowseProps {
  onCreate: () => void;
  onUpload: () => void;
}

export function Library({ active, open, onCreate, onUpload }: LibraryProps) {
  const input = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [sorted, sort] = useState(false);
  const [value, change] = useState('');
  const key = normalize(value);
  const client = useQueryClient();
  const user = useAuthStore((state) => state.user);

  const catalog = filter === 'allAlbums';
  const withPlaylists = !catalog && (!!key || filter !== 'album');
  const withAlbums = !!key || filter !== 'playlist';
  const playlists = usePlaylists(active && withPlaylists);
  const albums = useAlbums(active && withAlbums, catalog);
  const search = useCatalogSearch(catalog ? '' : value, active, 'library');
  const tracks = search.tracks;

  const items = useMemo(() => {
    const lists = withPlaylists ? (playlists.data ?? []) : [];
    const releases = withAlbums ? (albums.data ?? []) : [];
    const results = [
      ...lists
        .filter(
          (list) =>
            list.is_saved !== false && (!key || normalize(list.name || list.title || '').includes(key)),
        )
        .map(playlistItem),
      ...releases
        .filter(
          (album) =>
            !key || normalize([album.title, album.artist, album.album_artist].join(' ')).includes(key),
        )
        .sort((a, b) => Number(!!b.is_saved) - Number(!!a.is_saved))
        .map(albumItem),
    ];
    if (sorted) results.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    return results;
  }, [playlists.data, albums.data, withPlaylists, withAlbums, key, sorted]);

  function playlistActions(item: CatalogItem) {
    if (item.kind !== 'playlist' || !user) return null;
    const { playlist } = item;
    if (!canEditPlaylist(playlist, user)) return null;

    return (
      <PlaylistActionsMenu
        playlist={playlist}
        onChanged={(updated) => {
          void client.invalidateQueries({ queryKey: ['playlists', user.id] });
          void client.invalidateQueries({ queryKey: ['playlist', String(updated.id)] });
        }}
        onDeleted={(id) => {
          void client.invalidateQueries({ queryKey: ['playlists', user.id] });
          void client.invalidateQueries({ queryKey: ['search', 'library', user.id] });
          client.removeQueries({ queryKey: ['playlist', id] });
        }}
      />
    );
  }

  const publicLists =
    withPlaylists && !key
      ? (playlists.data ?? []).filter((list) => list.is_saved === false && list.is_public).map(playlistItem)
      : [];
  if (sorted) publicLists.sort((a, b) => a.name.localeCompare(b.name, 'ru'));

  const ready =
    (!withPlaylists || playlists.isSuccess) &&
    (!withAlbums || albums.isSuccess) &&
    (catalog || !key || (!search.pending && search.result.isSuccess));

  return (
    <section className={styles.browser}>
      <div className={styles.pageTitle}>
        <h1>медиатека</h1>
        <SearchField
          input={input}
          placeholder={catalog ? 'Поиск по альбомам' : 'Поиск в медиатеке'}
          value={value}
          change={change}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && value) {
              event.preventDefault();
              change('');
            }
          }}
        />
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.icon}
            onClick={onUpload}
            aria-label="Загрузить музыку"
            title="Загрузить музыку"
          >
            <Upload size={18} />
          </button>
          <button
            type="button"
            className={styles.addList}
            onClick={onCreate}
            title="Новый плейлист"
            aria-label="Новый плейлист"
          >
            <Plus size={20} />
            <span>Новый плейлист</span>
          </button>
        </div>
      </div>
      {!key && <LibraryShortcuts open={open} />}
      <div className={styles.libraryHeading}>
        <h2>{key ? 'результаты' : catalog ? 'все альбомы' : 'сохранённое'}</h2>
        {!key && (catalog || filter === 'album') && (
          <button
            type="button"
            className={styles.link}
            onClick={() => setFilter(catalog ? 'album' : 'allAlbums')}
          >
            {catalog ? 'Только сохранённые' : 'Все альбомы'}
          </button>
        )}
        {!key && (
          <div role="group" aria-label="Тип коллекции" className={styles.segments}>
            {filters.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={id === (catalog ? 'album' : filter)}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          className={styles.icon}
          title="По названию"
          aria-label="По названию"
          aria-pressed={sorted}
          onClick={() => sort(!sorted)}
        >
          <ArrowDownAZ size={20} />
        </button>
      </div>
      {withPlaylists && <QueryNotice query={playlists} error="Не удалось загрузить плейлисты." />}
      {withAlbums && <QueryNotice query={albums} error="Не удалось загрузить альбомы." />}
      {items.length > 0 && (
        <CatalogGrid key={key || filter} items={items} open={open} actions={playlistActions} />
      )}
      {publicLists.length > 0 && (
        <section className={styles.matchingTracks}>
          <h2>публичные плейлисты</h2>
          <CatalogGrid items={publicLists} open={open} actions={playlistActions} />
        </section>
      )}
      {key && !catalog && !search.pending && (
        <QueryNotice query={search.result} error="Не удалось найти треки." />
      )}
      {key && tracks.length > 0 && (
        <section className={styles.matchingTracks}>
          <h2>треки</h2>
          <TrackMatches key={key} tracks={tracks} pages={search.result} />
        </section>
      )}
      {ready && !items.length && !publicLists.length && !tracks.length && (
        <p className={styles.notice} role="status">
          {key
            ? catalog
              ? 'Подходящих альбомов нет.'
              : 'В медиатеке ничего не найдено.'
            : filter === 'album' || catalog
              ? 'В медиатеке пока нет альбомов.'
              : 'Создайте свой первый плейлист.'}
        </p>
      )}
    </section>
  );
}

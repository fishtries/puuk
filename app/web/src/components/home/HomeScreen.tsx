import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { MotionConfig, motion } from 'framer-motion';
import {
  ChevronLeft,
  ChevronRight,
  House,
  Keyboard,
  Layers2,
  Search,
  SlidersHorizontal,
  UserRound,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import type { ActiveView } from '../../types/player';
import type { Artist, Track } from '../../types/track';
import type { User } from '../../types/user';
import { useHotkeys } from '../../hooks/useHotkeys';
import { usePlayerStore } from '../../store/usePlayerStore';
import { useAlbumNavigationStore } from '../../store/useAlbumNavigationStore';
import { useShareNavigationStore } from '../../store/useShareNavigationStore';
import { SHARE_LINKS_ENABLED, entityShareId } from '../../utils/shareLinks';
import { TrackCardProvider } from '../common/TrackCard';
import { albumItem, artistItem, playlistItem, type CatalogItem } from '../catalog/catalogItems';
import { CatalogDetail } from '../catalog/CatalogDetail';
import { SearchPage } from '../catalog/SearchPage';
import { Library } from '../catalog/Library';
import { FloatingPlayerDock } from '../player/FloatingPlayerDock';
import { ApplePlayerDeck } from '../player/ApplePlayerDeck';
import { AmbientBackground } from '../player/AmbientBackground';
import { RightPanel } from '../layout/RightPanel';
import { PlaylistFormModal } from '../playlists/PlaylistFormModal';
import { UploadMusicModal } from '../playlists/UploadMusicModal';
import { ProfileCapsuleMenu } from '../profile/ProfileCapsuleMenu';
import { Appearance, Dialog, Shortcuts, SpeedDialog } from './DesktopSettings';
import { useDesktopSettings } from './useDesktopSettings';
import { Discover } from './Discover';
import styles from './HomeScreen.module.css';

const tabs = [
  ['home', 'Главная', House],
  ['search', 'Поиск', Search],
  ['library', 'Медиатека', Layers2],
] as const;

type Overlay = 'keys' | 'appearance' | 'speed' | 'create' | 'upload' | 'profile' | null;
type Page = { item: CatalogItem; trigger: HTMLElement | null };

function Header({
  user,
  tab,
  navigate,
  back,
  overlay,
  show,
}: {
  user: User;
  tab: ActiveView;
  navigate: (tab: ActiveView) => void;
  back?: () => void;
  overlay: Overlay;
  show: (value: Overlay) => void;
}) {
  const profile = useRef<HTMLButtonElement>(null);
  return (
    <header className={styles.header}>
      <div className={styles.brandGroup}>
        <button
          type="button"
          className={styles.brand}
          onClick={() => navigate('home')}
          aria-label="puuk · на главную"
        >
          puuk
        </button>
        {back && (
          <button type="button" className={styles.icon} aria-label="Назад" title="Назад" onClick={back}>
            <ChevronLeft size={20} />
          </button>
        )}
      </div>
      <nav className={styles.tabs} aria-label="Музыка">
        {tabs.map(([key, title, Icon]) => (
          <button
            type="button"
            key={key}
            aria-label={title}
            aria-current={key === tab ? 'page' : undefined}
            onClick={() => navigate(key)}
          >
            {tab === key && (
              <motion.span
                className={styles.activeTab}
                layoutId="desktop-tab"
                transition={{ type: 'spring', stiffness: 480, damping: 40 }}
              />
            )}
            <Icon size={19} fill={key === 'home' && key === tab ? 'currentColor' : 'none'} />
            {title}
          </button>
        ))}
      </nav>
      <div className={styles.tools}>
        <button
          type="button"
          className={styles.keys}
          aria-label="Горячие клавиши"
          title="Горячие клавиши"
          onClick={() => show('keys')}
        >
          <Keyboard size={22} />
        </button>
        <button
          type="button"
          className={styles.icon}
          aria-label="Оформление"
          title="Оформление"
          onClick={() => show('appearance')}
        >
          <SlidersHorizontal size={19} />
        </button>
        <button
          type="button"
          ref={profile}
          className={styles.icon}
          aria-label="Профиль"
          title={user?.username}
          aria-expanded={overlay === 'profile'}
          onClick={() => show(overlay === 'profile' ? null : 'profile')}
        >
          <UserRound size={19} />
        </button>
        <ProfileCapsuleMenu
          isOpen={overlay === 'profile'}
          user={user}
          anchorRef={profile}
          onClose={() => show(null)}
        />
      </div>
    </header>
  );
}

interface HomeScreenProps {
  user: User;
  onAddToPlaylist: (track: Track) => void;
  children?: ReactNode;
}

export function HomeScreen({ user, onAddToPlaylist, children: sharedPage }: HomeScreenProps) {
  const settings = useDesktopSettings();
  const full = usePlayerStore((s) => s.isFullscreen);
  const panel = usePlayerStore((s) => s.isRightPanelOpen);
  const tab = usePlayerStore((s) => s.activeView);
  const [pages, setPages] = useState<Page[]>([]);
  const [overlay, show] = useState<Overlay>(null);
  const [artists, chooseArtist] = useState<Artist[]>([]);
  const screen = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const client = useQueryClient();
  const previousFull = useRef(full);
  const page = pages.at(-1);
  const inCatalog = !page && !sharedPage;
  const close = () => show(null);

  useEffect(() => {
    void usePlayerStore.getState().loadHistory();
  }, [user.id]);
  useLayoutEffect(() => {
    if (full === previousFull.current) return;
    previousFull.current = full;
    const focus = document.querySelector<HTMLElement>(full ? '[data-player-shrink]' : '[data-player-toggle]');
    focus?.focus({ preventScroll: true });
  }, [full]);

  const revealCatalog = useCallback(() => {
    const player = usePlayerStore.getState();
    player.setIsFullscreen(false);
    if (window.innerWidth <= 978) player.setIsRightPanelOpen(false);
    if (sharedPage) useShareNavigationStore.getState().cancelNavigation();
    show(null);
  }, [sharedPage]);

  function navigate(next: ActiveView, focusSearch = false) {
    revealCatalog();
    setPages([]);
    usePlayerStore.getState().setActiveView(next);
    if (next === tab && inCatalog)
      screen.current
        ?.querySelectorAll('.' + styles.page + ':not([hidden]),[data-feed]')
        .forEach((el) => (el.scrollTop = 0));
    requestAnimationFrame(() => {
      if (next === 'search' && (focusSearch || next === tab)) input.current?.select();
      else screen.current?.focus({ preventScroll: true });
    });
  }

  const open = useCallback(
    (item: CatalogItem) => {
      const target = item.kind === 'album' ? item.album : item.kind === 'artist' ? item.artist : null;
      if (SHARE_LINKS_ENABLED && target && (item.kind === 'album' || item.kind === 'artist')) {
        const id = entityShareId(item.kind, target);
        if (id) {
          useShareNavigationStore.getState().navigateToTarget({ type: item.kind, id });
          return;
        }
      }
      const trigger = document.activeElement as HTMLElement | null;
      revealCatalog();
      setPages((prev) => (prev.at(-1)?.item.key === item.key ? prev : [...prev, { item, trigger }]));
      requestAnimationFrame(() => screen.current?.focus({ preventScroll: true }));
    },
    [revealCatalog],
  );

  useEffect(
    () =>
      useAlbumNavigationStore.subscribe((state) => {
        const album = state.consumePendingAlbum();
        if (album) open(albumItem(album));
      }),
    [open],
  );

  function back() {
    if (sharedPage) useShareNavigationStore.getState().cancelNavigation();
    else if (page) {
      setPages((prev) => prev.slice(0, -1));
      requestAnimationFrame(() => {
        const target = page.trigger?.offsetWidth ? page.trigger : screen.current;
        target?.focus({ preventScroll: true });
      });
    } else if (tab !== 'home') navigate('home');
  }
  useHotkeys(() => navigate('search', true), back);

  const onArtist = useCallback(
    (track: Pick<Track, 'artist' | 'artists'>) => {
      const credits = track.artists?.length ? track.artists : [{ name: track.artist }];
      const people = credits.map((person) => ({ ...person, track_count: 0, album_count: 0 }));
      if (people.length > 1) chooseArtist(people);
      else open(artistItem(people[0]));
    },
    [open],
  );
  const onAlbum = useCallback(
    (track: Track) => {
      const id = track.album_share_id || track.album_id;
      if (id)
        open(
          albumItem({
            id: String(id),
            share_id: track.album_share_id ?? undefined,
            title: track.album || 'Альбом',
            artist: track.album_artist || track.artist,
          }),
        );
    },
    [open],
  );

  return (
    <TrackCardProvider userId={user.id} addToPlaylist={onAddToPlaylist} onAlbum={onAlbum} onArtist={onArtist}>
      <MotionConfig reducedMotion="user">
        <div
          className={styles.desktop}
          data-controls={settings.style}
          data-full={full}
          data-panel={panel}
          style={{ '--accent': settings.accent } as CSSProperties}
        >
          {full && <AmbientBackground />}
          <div className={styles.workspace}>
            <main className={styles.screen} ref={screen} tabIndex={-1} hidden={full}>
              <Header
                user={user}
                tab={tab}
                navigate={navigate}
                back={inCatalog ? undefined : back}
                overlay={overlay}
                show={show}
              />
              <div className={styles.page} hidden={!inCatalog || tab !== 'home'}>
                <Discover split={settings.layout} open={open} />
              </div>
              <div className={styles.page} hidden={!inCatalog || tab !== 'search'}>
                <SearchPage input={input} active={inCatalog && tab === 'search'} open={open} />
              </div>
              <div className={styles.page} hidden={!inCatalog || tab !== 'library'}>
                <Library
                  active={inCatalog && tab === 'library'}
                  open={open}
                  onCreate={() => show('create')}
                  onUpload={() => show('upload')}
                />
              </div>
              {pages.map(({ item }, index) => (
                <div
                  key={item.key + '-' + index}
                  className={styles.page}
                  hidden={!!sharedPage || index !== pages.length - 1}
                >
                  <CatalogDetail item={item} open={open} back={back} />
                </div>
              ))}
              {sharedPage && <div className={styles.page}>{sharedPage}</div>}
            </main>
            {full && (
              <main className={styles.stage} aria-label="Музыкальный плеер">
                <button
                  type="button"
                  className={styles.stageBrand}
                  aria-label="Вернуться в каталог"
                  onClick={() => usePlayerStore.getState().setIsFullscreen(false)}
                >
                  puuk
                </button>
                <ApplePlayerDeck onAddToPlaylist={onAddToPlaylist} />
              </main>
            )}
            {panel && !full && (
              <div
                className={styles.shade}
                aria-hidden
                onClick={() => usePlayerStore.getState().setIsRightPanelOpen(false)}
              />
            )}
            {panel && <RightPanel />}
          </div>
          <FloatingPlayerDock onSpeed={() => show('speed')} onAddToPlaylist={onAddToPlaylist} />
          {overlay === 'keys' && <Shortcuts close={close} />}
          {overlay === 'appearance' && <Appearance settings={settings} close={close} />}
          {overlay === 'speed' && <SpeedDialog close={close} />}
          {artists.length > 0 && (
            <Dialog title="Выберите исполнителя" close={() => chooseArtist([])}>
              {artists.map((person) => (
                <button
                  type="button"
                  key={person.id || person.name}
                  className={styles.person}
                  onClick={() => {
                    chooseArtist([]);
                    open(artistItem(person));
                  }}
                >
                  {person.name}
                  <ChevronRight size={18} />
                </button>
              ))}
            </Dialog>
          )}
          <PlaylistFormModal
            isOpen={overlay === 'create'}
            mode="create"
            onClose={close}
            onSuccess={(list) => {
              void client.invalidateQueries({ queryKey: ['playlists', user.id] });
              open(playlistItem(list));
            }}
          />
          <UploadMusicModal isOpen={overlay === 'upload'} onClose={close} />
        </div>
      </MotionConfig>
    </TrackCardProvider>
  );
}

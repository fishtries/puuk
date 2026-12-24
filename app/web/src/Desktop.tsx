import { useState, useRef, useEffect } from 'react';
import type { User } from './types/user';
import { onApiSessionChange } from './api/client';
import { useShareNavigationStore } from './store/useShareNavigationStore';
import { Toaster } from 'sonner';
import { HomeScreen } from './components/home/HomeScreen';
import { LoginModal } from './components/auth/LoginModal';
import { DebugOverlay } from './components/debug/DebugOverlay';
import { TagEditorModal } from './components/tags/TagEditorModal';
import { AlbumEditorModal } from './components/albums/AlbumEditorModal';
import { AddToPlaylistModal } from './components/playlists/AddToPlaylistModal';

import { usePlayerStore } from './store/usePlayerStore';
import type { Track } from './types/track';

import styles from './App.module.css';
import { useTagEditorStore } from './store/useTagEditorStore';
import { useAlbumEditorStore } from './store/useAlbumEditorStore';
import { useAlbumNavigationStore } from './store/useAlbumNavigationStore';
import { SHARE_LINKS_ENABLED, parseShareTarget } from './utils/shareLinks';
import { TrackDetail } from './views/TrackDetail';
import { ArtistDetail } from './views/ArtistDetail';
import { AlbumDetail } from './views/AlbumDetail';
import type { Album } from './types/track';
import type { ArtistSummaryDTO } from './api/share';
import shareStyles from './views/ShareDetail.module.css';

export default function Desktop({ user }: { user: User }) {
  const share = useShareNavigationStore();
  const [trackForPlaylist, setTrackForPlaylist] = useState<Track | null>(null);

  const focusBeforeShare = useRef<HTMLElement | null>(null);
  const wasShare = useRef(false);
  const shareStage = useRef<HTMLElement>(null);

  useEffect(
    () =>
      useShareNavigationStore.subscribe((state, previous) => {
        if (state.currentTarget !== previous.currentTarget && state.currentTarget) {
          if (!previous.currentTarget) focusBeforeShare.current = document.activeElement as HTMLElement;
          usePlayerStore.getState().setIsFullscreen(false);
          if (window.innerWidth <= 978) usePlayerStore.getState().setIsRightPanelOpen(false);
        }
      }),
    [],
  );

  useEffect(() => {
    if (share.currentTarget && !wasShare.current) {
      focusBeforeShare.current ??= document.activeElement as HTMLElement;
    } else if (!share.currentTarget && wasShare.current) {
      if (focusBeforeShare.current?.isConnected) focusBeforeShare.current.focus();
      focusBeforeShare.current = null;
    }
    wasShare.current = Boolean(share.currentTarget);
  }, [share.currentTarget]);

  useEffect(() => {
    if (share.resolvedEntity || share.error) {
      const heading = shareStage.current?.querySelector<HTMLElement>('h1, h2');
      if (heading) {
        heading.tabIndex = -1;
        heading.focus();
      }
    }
  }, [share.resolvedEntity, share.error]);

  useEffect(
    () =>
      onApiSessionChange(() => {
        setTrackForPlaylist(null);
        useTagEditorStore.getState().closeTagEditor();
        useAlbumEditorStore.getState().closeAlbumEditor();
        useAlbumNavigationStore.setState({ pendingAlbum: null });
      }),
    [],
  );
  return (
    <div className={styles.appShell}>
      <HomeScreen user={user} onAddToPlaylist={setTrackForPlaylist}>
        {(share.currentTarget || window.location.pathname !== '/') && (
          <section ref={shareStage} className={shareStyles.stage} aria-label="По ссылке">
            {!share.currentTarget ? (
              <p role="status">
                {!SHARE_LINKS_ENABLED &&
                parseShareTarget(
                  `${window.location.pathname}${window.location.search}${window.location.hash}`,
                )
                  ? 'Ссылки пока недоступны'
                  : 'Некорректная ссылка'}
              </p>
            ) : share.isResolving ? (
              <p role="status">Загрузка…</p>
            ) : share.error ? (
              <div role="alert">
                <h1 className={shareStyles.title}>{share.error.message}</h1>
                {share.error.kind === 'retryable' && (
                  <button
                    type="button"
                    className={shareStyles.button}
                    onClick={() => void share.resolveCurrentTarget()}
                  >
                    Повторить
                  </button>
                )}
              </div>
            ) : share.resolvedEntity ? (
              <>
                {share.resolvedEntity.type === 'track' && (
                  <TrackDetail track={share.resolvedEntity.entity as Track} />
                )}
                {share.resolvedEntity.type === 'album' && (
                  <AlbumDetail
                    album={share.resolvedEntity.entity as Album}
                    resolved={{
                      album: share.resolvedEntity.entity as Album,
                      tracks: share.resolvedEntity.tracks,
                    }}
                  />
                )}
                {share.resolvedEntity.type === 'artist' && (
                  <ArtistDetail
                    artist={share.resolvedEntity.entity as ArtistSummaryDTO}
                    tracks={share.resolvedEntity.tracks}
                    albums={share.resolvedEntity.albums}
                  />
                )}
              </>
            ) : null}
          </section>
        )}
      </HomeScreen>

      {/* Auth, Diagnostics & Tag Editor Modals */}
      <LoginModal />
      <DebugOverlay />
      <TagEditorModal />
      <AlbumEditorModal />

      {/* Single instance: add-to-playlist dialog (opened from any track row) */}
      <AddToPlaylistModal track={trackForPlaylist} onClose={() => setTrackForPlaylist(null)} />

      <Toaster
        containerAriaLabel="Уведомления"
        toastOptions={{ closeButtonAriaLabel: 'Закрыть уведомление' }}
        theme="dark"
        position="bottom-center"
        offset={{ bottom: '128px' }}
      />
    </div>
  );
}

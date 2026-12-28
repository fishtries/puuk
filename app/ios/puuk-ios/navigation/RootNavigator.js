import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { usePreventRemove } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';

import MainTabsScreen from './MainTabs';
import AlbumScreen from '../features/albums/AlbumScreen';
import AlbumEditScreen from '../features/albums/AlbumEditScreen';
import PlaylistScreen from '../features/playlists/PlaylistScreen';
import PlaylistEditScreen from '../features/playlists/PlaylistEditScreen';
import DownloadedScreen from '../features/downloads/DownloadedScreen';
import TrackEditScreen from '../features/library/TrackEditScreen';
import ListeningHistoryScreen from '../features/library/ListeningHistoryScreen';
import { LibraryListeningProvider } from '../features/library/LibraryListeningContext';
import SearchTracksScreen from '../features/search/SearchTracksScreen';
import { GenreMixFamilyScreen, GenreMixStylesScreen, GenreMixStyleScreen, GenreMotionProvider, measureGenreView } from '../features/search/GenreMixScreens';
import GenrePillTransition from '../features/search/GenrePillTransition';
import { SearchHistoryProvider } from '../features/search/useSearchHistory';
import { TrackSwipeEdgesContext } from '../shared/components/TrackCard';
import { trackListBackGestureRange } from '../shared/components/trackSwipeMotion';
import { SERVER_URL } from '../shared/api/api';
import { useTranslation } from '../shared/localization/useLanguage';
import ArtistScreen from '../features/artists/ArtistScreen';
import ArtistCreditBulkScreen from '../features/artists/ArtistCreditBulkScreen';
import ArtistArtworkEditScreen from '../features/artists/ArtistArtworkEditScreen';

import EqualizerScreen from '../features/equalizer/EqualizerScreen';
import SettingsScreen from '../features/auth/SettingsScreen';
import AppearanceScreen from '../features/auth/AppearanceScreen';
import AccountScreen from '../features/auth/AccountScreen';
import { OfflineSettingsScreen } from '../features/auth/OfflineSettings';

const Stack = createNativeStackNavigator();
const viewportStyle = { flex: 1 };
const pillRouteOptions = ({ route }) => route.params?.pillTransition ? { animation: 'none' } : {};

function GenreFamilyRoute({ route, navigation, onClosePill, ...props }) {
  const reduceMotion = useReducedMotion();
  const origin = route.params?.pillOrigin;
  usePreventRemove(Boolean(origin) && !reduceMotion, ({ data: { action } }) => {
    const stack = navigation.getState();
    const returnsToSearch = stack.routes[stack.index - 1]?.name === 'MainTabs' &&
      (action.type === 'GO_BACK' || (action.type === 'POP' && action.payload?.count === 1));
    if (navigation.isFocused() && returnsToSearch) {
      onClosePill(navigation, action, route.params.family, origin);
    } else {
      navigation.dispatch(action);
    }
  });
  return <GenreMixFamilyScreen {...props} route={route} navigation={navigation} onBack={navigation.goBack} />;
}

function trackListLayout({ children }) {
  return <TrackSwipeEdgesContext.Provider value={true}>{children}</TrackSwipeEdgesContext.Provider>;
}

const RootNavigator = React.memo(function RootNavigator({
  tracks,
  isPlaying,
  currentTrack,
  playTrack,
  playTrackList,
  startWave,
  isModalOpen,
  setTrackToManage,
  onAddToPlaylist,
  onEditTrack,
  currentUser,
  onOpenAuthModal,
  expandProgress,
  isPlayerVisible,
  onExpand,
  dismissProgress,
  dismissDragY,
  onDismiss,
  onLoadMoreTracks,
  hasMoreTracks,
  isLoadingMoreTracks,
  onRefreshTracks,
  syncStatus,
  onRetry,
  moodRatings,
  genreCatalog,
  genreCatalogLoading,
  genreCatalogError,
  genreOffline,
  onRetryGenreCatalog,
  onPlayGenre,
  playingGenre,
}) {
  const translate = useTranslation();
  const { width } = useWindowDimensions();
  const reduceMotion = useReducedMotion();
  const viewport = useRef(null);
  const viewportLayout = useRef(null);
  const nextPillId = useRef(0);
  const activePill = useRef(null);
  const [pill, setPill] = useState(null);

  const dismissPill = useCallback(id => {
    if (activePill.current?.id !== id) return;
    clearTimeout(activePill.current.handoffTimeout);
    activePill.current = null;
    setPill(null);
  }, []);

  const revealGenrePage = useCallback(id => {
    if (activePill.current?.id !== id) return;
    clearTimeout(activePill.current.handoffTimeout);
    setPill(current => current?.id === id && !current.reveal ? { ...current, reveal: true } : current);
  }, []);

  const onPillCovered = useCallback(id => {
    const pending = activePill.current;
    if (pending?.id !== id) return;
    const { navigation, item, action } = pending;
    if (!navigation.isFocused()) {
      dismissPill(id);
      return;
    }
    if (action) {
      navigation.dispatch(action);
      revealGenrePage(id);
      return;
    }
    // Let the destination take over even if its image request is stalled.
    pending.handoffTimeout = setTimeout(() => revealGenrePage(id), 1500);
    navigation.navigate('GenreFamily', { family: item, pillTransition: id, pillOrigin: pending.geometry });
  }, [dismissPill, revealGenrePage]);

  const abortPillReturn = useCallback(id => {
    const pending = activePill.current;
    if (pending?.id !== id || !pending.action) return;
    dismissPill(id);
    if (pending.navigation.isFocused()) pending.navigation.dispatch(pending.action);
  }, [dismissPill]);

  const closeGenreFamily = useCallback((navigation, action, item, geometry) => {
    if (activePill.current?.action) return;
    const bounds = viewportLayout.current;
    if (!bounds || Math.abs(bounds.width - geometry.width) > 1 || Math.abs(bounds.height - geometry.height) > 1) {
      navigation.dispatch(action);
      return;
    }
    if (activePill.current) dismissPill(activePill.current.id);
    const id = ++nextPillId.current;
    activePill.current = { id, navigation, action, handoffTimeout: setTimeout(() => abortPillReturn(id), 1500) };
    setPill({ id, item, ...geometry, closing: true });
  }, [abortPillReturn, dismissPill]);

  const openGenreFamily = useCallback((navigation, item, source) => {
    if (activePill.current || !navigation.isFocused()) return;
    if (!source || reduceMotion) {
      navigation.navigate('GenreFamily', { family: item });
      return;
    }

    const id = ++nextPillId.current;
    activePill.current = { id, navigation, item };
    measureGenreView(viewport.current, measured => {
      if (activePill.current?.id !== id) return;
      if (!navigation.isFocused()) {
        dismissPill(id);
        return;
      }
      const bounds = measured ?? viewportLayout.current;
      if (!(bounds?.width > 0 && bounds.height > 0)) {
        dismissPill(id);
        navigation.navigate('GenreFamily', { family: item });
        return;
      }
      const geometry = {
        width: bounds.width, height: bounds.height,
        viewportX: bounds.x, viewportY: bounds.y,
        origin: { ...source, x: source.x - bounds.x, y: source.y - bounds.y },
      };
      activePill.current.geometry = geometry;
      setPill({ id, item, ...geometry });
    }, viewportLayout.current);
  }, [dismissPill, reduceMotion]);

  useEffect(() => () => {
    clearTimeout(activePill.current?.handoffTimeout);
    activePill.current = null;
  }, []);
  const mainTabsNavRef = useRef(null);
  const handleOpenGenreFamily = useCallback(
    (item, source) => {
      if (mainTabsNavRef.current) {
        openGenreFamily(mainTabsNavRef.current, item, source);
      }
    },
    [openGenreFamily],
  );

  // The full-screen pop starts between the row actions. iOS also has a separate screen-edge pop.
  const trackListOptions = React.useMemo(() => ({
    fullScreenGestureEnabled: true,
    gestureResponseDistance: trackListBackGestureRange(width),
  }), [width]);
  const screens = (
    <Stack.Navigator screenOptions={{ headerShown: false }}>
      <Stack.Screen name="MainTabs">
        {(props) => {
          mainTabsNavRef.current = props.navigation;
          return (
            <MainTabsScreen
              {...props}
              tracks={tracks}
              isPlaying={isPlaying}
              currentTrack={currentTrack}
              playTrack={playTrack}
              playTrackList={playTrackList}
              startWave={startWave}
              isModalOpen={isModalOpen}
              setTrackToManage={setTrackToManage}
              currentUser={currentUser}
              onOpenAuthModal={onOpenAuthModal}
              expandProgress={expandProgress}
              isPlayerVisible={isPlayerVisible}
              onExpand={onExpand}
              dismissProgress={dismissProgress}
              dismissDragY={dismissDragY}
              onDismiss={onDismiss}
              onLoadMoreTracks={onLoadMoreTracks}
              hasMoreTracks={hasMoreTracks}
              isLoadingMoreTracks={isLoadingMoreTracks}
              onRefreshTracks={onRefreshTracks}
              syncStatus={syncStatus}
              onRetry={onRetry}
              moodRatings={moodRatings}
              genreCatalog={genreCatalog}
              genreCatalogLoading={genreCatalogLoading}
              genreCatalogError={genreCatalogError}
              genreOffline={genreOffline}
              onOpenGenreFamily={handleOpenGenreFamily}
              returningGenreId={pill?.closing ? pill.item.id : undefined}
              onRetryGenreCatalog={onRetryGenreCatalog}
              playingGenre={playingGenre}
              onPlayGenre={onPlayGenre}
            />
          );
        }}
      </Stack.Screen>
      <Stack.Screen name="Settings">
        {(props) => <SettingsScreen {...props} currentUser={currentUser} />}
      </Stack.Screen>
      <Stack.Screen name="GenreFamily" options={pillRouteOptions}>
        {(props) => <GenreFamilyRoute {...props} catalog={genreCatalog} loading={genreCatalogLoading} error={genreCatalogError} offline={genreOffline} onRetry={onRetryGenreCatalog}
          onClosePill={closeGenreFamily}
          onBackdropReady={() => {
            const id = props.route.params?.pillTransition;
            if (id != null) revealGenrePage(id);
          }}
          onPlay={onPlayGenre} playingGenre={playingGenre} onOpenStyles={(family) => props.navigation.navigate('GenreStyles', { family })} isActive={props.navigation.isFocused()} />}
      </Stack.Screen>
      <Stack.Screen name="GenreStyles">
        {(props) => <GenreMixStylesScreen {...props} catalog={genreCatalog} offline={genreOffline} onBack={props.navigation.goBack} onOpenStyle={(style) => props.navigation.navigate('GenreStyle', { style, parent: props.route.params?.family })} isActive={props.navigation.isFocused()} />}
      </Stack.Screen>
      <Stack.Screen name="GenreStyle">
        {(props) => <GenreMixStyleScreen {...props} onBack={props.navigation.goBack} onPlay={onPlayGenre} playingGenre={playingGenre} isActive={props.navigation.isFocused()} />}
      </Stack.Screen>
      <Stack.Screen name="Appearance" component={AppearanceScreen} />
      <Stack.Screen name="Account">
        {(props) => <AccountScreen {...props} currentUser={currentUser} />}
      </Stack.Screen>
      <Stack.Screen name="Equalizer" component={EqualizerScreen} />
      <Stack.Screen name="OfflineSettings" component={OfflineSettingsScreen} />
      <Stack.Screen name="ArtistCreditBulk">
        {(props) => (
          <ArtistCreditBulkScreen {...props} currentUser={currentUser} />
        )}
      </Stack.Screen>
      <Stack.Screen name="ArtistEdit">
        {(props) => (
          <ArtistArtworkEditScreen {...props} currentUser={currentUser} />
        )}
      </Stack.Screen>
      <Stack.Screen name="AlbumEdit" component={AlbumEditScreen} />
      <Stack.Screen name="PlaylistEdit">
        {(props) => <PlaylistEditScreen {...props} currentUser={currentUser} />}
      </Stack.Screen>
      <Stack.Screen
        name="TrackEdit"
        component={TrackEditScreen}
        options={{ presentation: 'fullScreenModal' }}
      />
      <Stack.Group screenLayout={trackListLayout} screenOptions={trackListOptions}>
        <Stack.Screen name="Album">
          {(props) => (
            <AlbumScreen
              {...props}
              onPlayTrackList={playTrackList}
              onPressEllipsis={setTrackToManage}
            />
          )}
        </Stack.Screen>
        <Stack.Screen name="ArtistDetail">
          {(props) => (
            <ArtistScreen
              {...props}
              currentUser={currentUser}
              onPlayTrack={playTrack}
              onPlayTrackList={playTrackList}
              onPressEllipsis={setTrackToManage}
            />
          )}
        </Stack.Screen>
        <Stack.Screen name="Playlist">
          {(props) => (
            <PlaylistScreen
              {...props}
              currentUser={currentUser}
              playingEntryId={currentTrack?.playlist_entry_id}
              isCovered={isModalOpen || isPlayerVisible}
              onPlayTrackList={playTrackList}
              onAddToPlaylist={onAddToPlaylist}
              onEditTrack={onEditTrack}
            />
          )}
        </Stack.Screen>
        <Stack.Screen name="Downloaded">
          {(props) => <DownloadedScreen {...props} isCovered={isModalOpen || isPlayerVisible} onPlayTrackList={playTrackList} />}
        </Stack.Screen>
        <Stack.Screen name="ListeningHistory" options={{
          headerShown: true,
          title: translate('recentlyPlayed'),
          headerStyle: { backgroundColor: '#000' },
          headerTintColor: '#F6F6F6',
          headerBackButtonDisplayMode: 'minimal',
          headerShadowVisible: false,
        }}>
          {() => (
            <ListeningHistoryScreen
              userId={currentUser?.id}
              currentTrack={currentTrack}
              isPlaying={isPlaying}
              onPlayTrack={playTrack}
              onPressEllipsis={setTrackToManage}
            />
          )}
        </Stack.Screen>
        <Stack.Screen name="SearchTracks" options={{
          headerShown: true,
          title: translate('searchAllTracks'),
          headerStyle: { backgroundColor: '#000' },
          headerTintColor: '#F6F6F6',
          headerBackButtonDisplayMode: 'minimal',
          headerShadowVisible: false,
        }}>
          {(props) => (
            <SearchTracksScreen
              {...props}
              currentTrack={currentTrack}
              isPlaying={isPlaying}
              onPlayTrack={playTrack}
              onPressEllipsis={setTrackToManage}
            />
          )}
        </Stack.Screen>
      </Stack.Group>
    </Stack.Navigator>
  );
  return (
    <LibraryListeningProvider key={currentUser?.id ?? 'guest'} userId={currentUser?.id}>
      <SearchHistoryProvider key={SERVER_URL} userId={currentUser?.id} serverUrl={SERVER_URL}>
        <View ref={viewport} collapsable={false} style={viewportStyle}
          onLayout={event => { viewportLayout.current = event.nativeEvent.layout; }}>
          <GenreMotionProvider expandProgress={expandProgress}>{screens}</GenreMotionProvider>
          {pill && <GenrePillTransition key={pill.id} transition={pill} onCovered={onPillCovered}
            onDismissed={dismissPill} onPosterError={abortPillReturn} />}
        </View>
      </SearchHistoryProvider>
    </LibraryListeningProvider>
  );
});

export default RootNavigator;

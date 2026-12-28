import React from 'react';
import { authFetch } from '../../../shared/api/api';
import { getArtists, getArtist } from '../../../shared/api/artists';
jest.mock('../../../shared/api/api', () => ({
  ...jest.requireActual('../../../shared/api/api'),
  authFetch: jest.fn(),
}));
jest.mock('../../../shared/api/artists', () => ({
  getArtists: jest.fn(),
  getArtist: jest.fn(),
}));
import TestRenderer, { act } from 'react-test-renderer';
import {
  ActionSheetIOS,
  AccessibilityInfo,
  ActivityIndicator,
  AppState,
  Dimensions,
  StyleSheet,
  Text,
} from 'react-native';
import { PlaybackLoadingContext } from '../../../shared/components/TrackCard';
import * as settings from '../../../shared/storage/settings';

jest.mock('@expo/ui/community/menu', () => ({ MenuView: 'NativeMenu' }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Icon' }));

jest.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn, ...args) => fn(...args),
}));

jest.mock('react-native-reanimated', () => {
  const { View, Text } = require('react-native');
  const transition = (direction) => ({
    duration: (ms) => ({
      direction,
      ms,
      delay(value) {
        this.delayMs = value;
        return this;
      },
      easing(value) {
        this.curve = value;
        return this;
      },
      withInitialValues(value) {
        this.from = value;
        return this;
      },
      withTargetValues(value) {
        this.to = value;
        return this;
      },
      springify: () => ({}),
    }),
  });
  return {
    __esModule: true,
    default: {
      createAnimatedComponent: (Comp) => Comp,
      View,
      Text,
    },
    useSharedValue: (value) => require('react').useRef({ value }).current,
    useAnimatedStyle: (fn) => fn(),
    withTiming: (value) => value,
    withRepeat: (value) => value,
    cancelAnimation: jest.fn(),
    Easing: { bezier: (...points) => points },
    LinearTransition: transition('layout'),
    FadeOutUp: transition('out-up'),
    FadeInDown: transition('in-from-below'),
  };
});

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(() => Promise.resolve()),
  ImpactFeedbackStyle: {
    Light: 'light',
    Medium: 'medium',
    Heavy: 'heavy',
  },
}));

jest.mock('expo-linear-gradient', () => {
  const { View } = require('react-native');
  return {
    LinearGradient: (props) => <View {...props} testID="linear-gradient" />,
  };
});

// YourMixCard checks for the native fallback once when the module loads.
const expo = require('expo-modules-core');
const { requireOptionalNativeModule, requireNativeViewManager } = expo;
jest
  .spyOn(expo, 'requireOptionalNativeModule')
  .mockImplementation((name) =>
    name === 'PuukAurora' ? {} : requireOptionalNativeModule(name),
  );
jest
  .spyOn(expo, 'requireNativeViewManager')
  .mockImplementation((name) =>
    name === 'PuukAurora' ? 'NativeAurora' : requireNativeViewManager(name),
  );
const YourMixCard = require('../YourMixCard').default;
jest.restoreAllMocks();

describe('YourMixCard', () => {
  const caption = (tree) =>
    tree.root
      .findByProps({ testID: 'your-mix-subtitle' })
      .findAllByType(Text)
      .map((node) => node.props.children)
      .join(' ');
  const other = (tree) => tree.root.findByProps({ testID: 'mood-other' });
  const chooseGenre = (tree, name) => {
    other(tree).props.onLongPress();
    const [sheet, select] =
      ActionSheetIOS.showActionSheetWithOptions.mock.lastCall;
    const index = sheet.options.findIndex(
      (option) => option.toLowerCase() === name,
    );
    expect(index).toBeGreaterThanOrEqual(0);
    select(index);
  };
  const toggleGenre = (tree, name) =>
    other(tree).props.accessibilityState.selected
      ? tree.root.findByProps({ testID: 'mood-wave' }).props.onPress()
      : chooseGenre(tree, name);
  beforeEach(() => {
    jest
      .spyOn(ActionSheetIOS, 'showActionSheetWithOptions')
      .mockImplementation(() => {});
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('animates only on the active home screen with motion enabled', async () => {
    let setMotion;
    let setAppState;
    const removeMotion = jest.fn();
    const removeAppState = jest.fn();
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockResolvedValue(false);
    jest
      .spyOn(AccessibilityInfo, 'addEventListener')
      .mockImplementation((_, cb) => {
        setMotion = cb;
        return { remove: removeMotion };
      });
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, cb) => {
      setAppState = cb;
      return { remove: removeAppState };
    });
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(<YourMixCard isVisible={false} />);
    });
    const animating = () =>
      renderer.root.findAllByProps({ testID: 'your-mix-aurora-motion' })
        .length > 0;
    act(() => setAppState('active'));
    expect(animating()).toBe(false);
    act(() => renderer.update(<YourMixCard isVisible />));
    expect(animating()).toBe(true);
    act(() => setMotion(true));
    expect(animating()).toBe(false);
    act(() => setMotion(false));
    expect(animating()).toBe(true);
    act(() => setAppState('background'));
    expect(animating()).toBe(false);
    act(() => setAppState('active'));
    expect(animating()).toBe(true);
    act(() => renderer.update(<YourMixCard isVisible={false} />));
    expect(animating()).toBe(false);
    act(() => renderer.unmount());
    expect(removeMotion).toHaveBeenCalled();
    expect(removeAppState).toHaveBeenCalled();
  });

  test('uses the amber native fallback only after GL fails and stops the fallback when paused', async () => {
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockResolvedValue(false);
    jest
      .spyOn(AppState, 'addEventListener')
      .mockImplementation((_, onChange) => {
        onChange('active');
        return { remove() {} };
      });
    const card = (trackMoodId, paused = false) => (
      <YourMixCard trackMoodId={trackMoodId} paused={paused} />
    );
    let tree;
    await act(async () => {
      tree = TestRenderer.create(card(null));
    });
    const wave = () =>
      tree.root.findByProps({ testID: 'your-mix-aurora-motion' });
    expect(wave().props).toMatchObject({ index: 0, frameIntervalMs: 32 });
    act(() => wave().props.onFailure(true));
    const native = wave();
    expect(native.type).toBe('NativeAurora');
    for (const mood of [
      null,
      'electronic',
      'hip-hop',
      'pop',
      'latin',
      'ambient',
    ]) {
      act(() => tree.update(card(mood)));
      expect(wave()).toBe(native);
      expect(wave().props.mood).toBe(0);
    }
    act(() => tree.update(card('ambient', true)));
    expect(
      tree.root.findAllByProps({ testID: 'your-mix-aurora-motion' }),
    ).toHaveLength(0);
    act(() => tree.update(card('rock')));
    expect(wave().props).toMatchObject({ accessible: false, mood: 0 });
    act(() => tree.unmount());
  });

  test.each([320, 375, 430])(
    'orbit fits %i pt and routes taps and swipes to real sources',
    async (width) => {
      jest
        .spyOn(Dimensions, 'get')
        .mockReturnValue({ width, height: width * 2, scale: 3, fontScale: 1 });
      jest.spyOn(settings, 'getSettings').mockReturnValue({ language: 'ru' });
      const sources = {
        favorites: [{ id: 1 }],
        recent: [{ id: 2 }],
        vault: [{ id: 3 }],
      };
      const start = jest.fn();
      const play = jest.fn();
      const pan = jest.spyOn(require('react-native').PanResponder, 'create');
      let tree;
      await act(async () => {
        tree = TestRenderer.create(
          <YourMixCard
            bottomInset={150}
            onPress={start}
            onPlayGenre={jest.fn()}
            sources={sources}
            onPlayTrackList={play}
          />,
        );
      });
      const part = (name) =>
        tree.root.findByProps({ testID: 'your-mix-' + name });
      const style = (name) => StyleSheet.flatten(part(name).props.style);
      const tap = (id) =>
        act(() =>
          tree.root.findByProps({ testID: 'mood-' + id }).props.onPress(),
        );
      const swipe = (dx) =>
        act(() =>
          pan.mock.lastCall[0].onPanResponderRelease(null, { dx, vx: 0 }),
        );
      expect(style('artwork').height).toBeCloseTo(width * 1.41);
      expect(
        style('hero').marginBottom +
          12 +
          width * (1.41 - 1.235 - 0.097 - 0.0307 - 0.042),
      ).toBeCloseTo(width * 0.065, 0);
      expect(caption(tree)).toBe('на основе твоих вкусов');
      tap('favorites');
      expect(caption(tree)).toBe('только из избранного');
      expect(play).not.toHaveBeenCalled();
      await act(async () => part('card').props.onPress());
      expect(play).toHaveBeenCalledWith(sources.favorites, 0);
      swipe(110);
      expect(caption(tree)).toBe('на основе твоих вкусов');
      swipe(110);
      expect(caption(tree)).toBe('по недавним прослушиваниям');
      swipe(110);
      expect(caption(tree)).toBe('давно не звучало');
      swipe(-110);
      act(() => part('return').props.onPress());
      expect(caption(tree)).toBe('на основе твоих вкусов');
      expect(start).not.toHaveBeenCalled();
      tap('favorites');
      tap('wave');
      await act(async () => part('card').props.onPress());
      expect(start).toHaveBeenCalledTimes(1);
      act(() => tree.unmount());
    },
  );

  test('seven fixed positions route a verified discovery and a Vacations seed without falling back to a genre', async () => {
    jest.spyOn(settings, 'getSettings').mockReturnValue({ language: 'ru' });
    const tracks = [
      { id: 1 },
      { id: 2 },
      { id: 3 },
      { id: 4 },
      { id: 5 },
      { id: 6 },
      { id: 7 },
      { id: 7 },
    ];
    const sources = {
      history: [tracks[0]],
      favorites: [tracks[1]],
      vault: [tracks[2]],
      recent: [],
      current: tracks[3],
      ratings: { dislikes: new Set(['5']) },
      sections: [{ tracks }],
    };
    const play = jest.fn(),
      seed = jest.fn(),
      wave = jest.fn(),
      genre = jest.fn();
    let tree;
    await act(async () => {
      tree = TestRenderer.create(
        <YourMixCard
          onPlayTrack={seed}
          onPlayTrackList={play}
          onPress={wave}
          onPlayGenre={genre}
          sources={sources}
        />,
      );
    });
    const part = (id) => tree.root.findByProps({ testID: id });
    const tap = (id) => act(() => part('mood-' + id).props.onPress());
    const start = () => act(async () => part('your-mix-card').props.onPress());
    const ids = [
      'wave',
      'favorites',
      'discoveries',
      'vacations',
      'other',
      'vault',
      'recent',
    ];
    expect(
      ids.map((id) => part('mood-' + id).props.accessibilityLabel),
    ).toEqual([
      'Моя волна',
      'Любимое',
      'Открытия',
      'Vacations',
      'Другое',
      'Архив',
      'Недавнее',
    ]);
    tap('recent');
    expect(caption(tree)).toBe('история пока пуста');
    expect(part('your-mix-card').props.disabled).toBe(true);
    await start();
    tap('discoveries');
    authFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [{ id: '6' }],
    });
    await start();
    expect(play).toHaveBeenCalledWith([{ id: 7 }], 0);
    authFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => Array(2001).fill({ id: 6 }),
    });
    await start();
    expect(caption(tree)).toBe('не удалось проверить всю историю');
    expect(play).toHaveBeenCalledTimes(1);
    tap('vacations');
    getArtists.mockResolvedValueOnce([{ id: 'x', name: 'Summer Vacations' }]);
    await start();
    expect(seed).not.toHaveBeenCalled();
    expect(caption(tree)).toBe('нет доступных треков Vacations');
    getArtists.mockResolvedValueOnce([{ id: 'v', name: 'VACATIONS' }]);
    getArtist.mockResolvedValueOnce({
      artist: { name: 'Vacations' },
      popular_tracks: [{ id: 5 }, { id: 8 }],
    });
    await start();
    expect(seed).toHaveBeenCalledWith({ id: 8 }, { source: 'search' });
    tap('other');
    await start();
    expect(ActionSheetIOS.showActionSheetWithOptions).toHaveBeenCalled();
    expect(genre).not.toHaveBeenCalled();
    expect(wave).not.toHaveBeenCalled();
    act(() => tree.unmount());
  });

  test('switching vibes cancels a pending discovery before playback', async () => {
    const play = jest.fn();
    const sources = {
      history: [],
      favorites: [],
      vault: [],
      sections: [{ tracks: [{ id: 1 }] }],
    };
    let tree, resolve, pending;
    authFetch.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await act(async () => {
      tree = TestRenderer.create(
        <YourMixCard onPlayTrackList={play} sources={sources} />,
      );
    });
    const press = (id) => tree.root.findByProps({ testID: id }).props.onPress();
    act(() => press('mood-discoveries'));
    act(() => {
      pending = press('your-mix-card');
    });
    act(() => press('mood-vault'));
    await act(async () => {
      resolve({ ok: true, json: async () => [] });
      await pending;
    });
    expect(play).not.toHaveBeenCalled();
    act(() => tree.unmount());
  });

  test('track and genre previews leave the amber GL surface unchanged', async () => {
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockResolvedValue(false);
    const start = jest.fn();
    const play = jest.fn();
    const card = (trackMoodId) => (
      <YourMixCard
        trackMoodId={trackMoodId}
        onPress={start}
        onPlayGenre={play}
      />
    );
    let tree;
    await act(async () => {
      tree = TestRenderer.create(card('jazz'));
    });
    const wave = () =>
      tree.root.findByProps({ testID: 'your-mix-aurora-motion' });
    const surface = wave();
    expect(surface.props.index).toBe(0);
    expect(tree.root.findAllByProps({ testID: 'mood-jazz' })).toHaveLength(0);
    await act(async () =>
      tree.root.findByProps({ testID: 'your-mix-card' }).props.onPress(),
    );
    expect(start).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
    const preview = () => toggleGenre(tree, 'pop');
    act(preview);
    expect(wave().props.index).toBe(0);
    act(() => tree.update(card('rock')));
    expect(wave().props.index).toBe(0);
    act(preview);
    expect(wave().props.index).toBe(0);
    act(() => tree.update(card(null)));
    expect(wave()).toBe(surface);
    expect(wave().props.index).toBe(0);
    act(() => tree.unmount());
  });

  test('shows the genre and matching style without restarting the surface or the title', async () => {
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockResolvedValue(false);
    jest.spyOn(settings, 'getSettings').mockReturnValue({ language: 'ru' });
    const play = jest.fn();
    const card = (style) => (
      <YourMixCard
        trackMoodId="hip-hop"
        trackStyle={style}
        onPlayGenre={play}
      />
    );
    let tree;
    await act(async () => {
      tree = TestRenderer.create(card('Cloud Rap'));
    });
    const subtitle = () => caption(tree);
    const surface = () =>
      tree.root.findByProps({ testID: 'your-mix-aurora-motion' });
    const title = () =>
      tree.root
        .findAllByType(Text)
        .find((t) => t.props.children === 'your mix');
    const row = () =>
      tree.root.findByProps({ testID: 'your-mix-subtitle-row' });
    const original = surface();
    const heading = title();
    const genre = () => tree.root.findByProps({ testID: 'your-mix-genre' });
    const divider = () => tree.root.findByProps({ testID: 'your-mix-divider' });
    const style = () => tree.root.findByProps({ testID: 'your-mix-subgenre' });
    const container = row();
    const label = genre();
    const dot = divider();
    const first = style();
    expect(container.props.entering).toBeUndefined();
    expect(first.props.entering).toMatchObject({
      direction: 'in-from-below',
      from: { transform: [{ translateY: 20 }] },
    });
    expect(first.props.exiting).toMatchObject({
      direction: 'out-up',
      to: { transform: [{ translateY: -20 }] },
    });
    expect(subtitle()).toBe('Хип-хоп · Cloud Rap');
    act(() => tree.update(card('Trap')));
    expect(subtitle()).toBe('Хип-хоп · Trap');
    expect(row()).toBe(container);
    expect(genre()).toBe(label);
    expect(divider()).toBe(dot);
    expect(style()).not.toBe(first);
    const second = style();
    const slideIn = second.props.entering;
    act(() => tree.update(card('Trap')));
    expect(style()).toBe(second);
    expect(surface()).toBe(original);
    expect(title()).toBe(heading);
    const preview = () => toggleGenre(tree, 'pop');
    act(preview);
    expect(subtitle()).toBe('микс · pop');
    expect(genre()).not.toBe(label);
    expect(genre().props.entering).toBe(slideIn);
    expect(title()).toBe(heading);
    act(preview);
    expect(subtitle()).toBe('Хип-хоп · Trap');
    act(() => tree.update(card(null)));
    expect(subtitle()).toBe('Хип-хоп');
    act(() => tree.update(<YourMixCard />));
    expect(subtitle()).toBe('на основе твоих вкусов');
    act(() => tree.unmount());
  });

  test('the electronic mix fits the selected style and animates the whole row around its slide', async () => {
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockResolvedValue(false);
    jest.spyOn(settings, 'getSettings').mockReturnValue({ language: 'en' });
    const styles = ['House', 'Drum & Bass'].map((name) => ({
      id: name,
      name_en: name,
      parent_id: 'electronic',
      track_count: 7,
    }));
    let tree;
    await act(async () => {
      tree = TestRenderer.create(
        <YourMixCard onPlayGenre={jest.fn()} genreStyles={styles} />,
      );
    });
    const part = (name) =>
      tree.root.findByProps({ testID: 'your-mix-' + name });
    act(() => chooseGenre(tree, 'electronic'));
    const menu = tree.root.findByType('NativeMenu');
    const choose = (name) =>
      act(async () => {
        await menu.props.onPressAction({
          nativeEvent: { event: 'style:' + name },
        });
      });
    const row = part('subtitle');
    const genre = part('genre');
    const dot = part('divider');
    const chevron = part('chevron');
    const layout = row.props.layout;
    expect(layout).toMatchObject({
      direction: 'layout',
      ms: 400,
      curve: [0.33, 0, 0.25, 1],
    });
    expect(StyleSheet.flatten(row.props.style)).toMatchObject({
      gap: 8,
      minHeight: 44,
    });
    expect(StyleSheet.flatten(dot.props.style).marginLeft).toBeUndefined();
    expect(dot.props.layout).toBe(layout);
    expect(chevron.props.layout).toBe(layout);
    expect(menu.findAllByType(Text)).toHaveLength(0);
    await choose('House');
    const resize = (width) =>
      act(() =>
        menu.parent.props.onLayout({
          nativeEvent: { layout: { width, height: 44 } },
        }),
      );
    const trigger = () => menu.findByProps({ accessibilityRole: 'button' });
    resize(193);
    expect(trigger().props.style).toEqual({ width: 193, height: 44 });
    expect(trigger().props.accessibilityValue.text).toBe(
      'electronic mix · House',
    );
    const house = part('subgenre');
    expect(caption(tree)).toBe('electronic mix · House');
    for (const item of [genre, dot, house]) {
      const style = StyleSheet.flatten(item.props.style);
      expect(style.textShadowColor).toBeUndefined();
      expect(style.textShadowRadius).toBeUndefined();
    }
    const exit = house.props.exiting;
    expect(exit).toMatchObject({
      direction: 'out-up',
      ms: 320,
      curve: layout.curve,
    });
    const slot = house.parent;
    expect(slot.props.layout).toBe(layout);
    expect(StyleSheet.flatten(slot.props.style).width).toBeUndefined();
    expect(StyleSheet.flatten(slot.props.style).overflow).toBe('visible');
    await choose('Drum & Bass');
    resize(236);
    expect(trigger().props.style).toEqual({ width: 236, height: 44 });
    expect(trigger().props.accessibilityValue.text).toBe(
      'electronic mix · Drum & Bass',
    );
    expect(caption(tree)).toBe('electronic mix · Drum & Bass');
    const enter = part('subgenre').props.entering;
    expect(enter).toMatchObject({
      direction: 'in-from-below',
      curve: layout.curve,
    });
    expect(enter.delayMs).toBeLessThan(exit.ms);
    expect(enter.ms + enter.delayMs).toBe(layout.ms);
    expect(part('subgenre')).not.toBe(house);
    expect(part('subgenre').parent).toBe(slot);
    expect(part('genre')).toBe(genre);
    expect(part('divider')).toBe(dot);
    expect(part('chevron')).toBe(chevron);
    expect(part('subtitle')).toBe(row);
    expect(tree.root.findByType('NativeMenu')).toBe(menu);
    act(() => tree.unmount());
  });

  test('the native subtitle menu selects a playable style without changing the heading or interrupting other music', async () => {
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockResolvedValue(false);
    jest.spyOn(settings, 'getSettings').mockReturnValue({ language: 'en' });
    const play = jest.fn().mockResolvedValue(true);
    const wave = jest.fn();
    const pop = { id: 'pop', kind: 'family', name_en: 'Pop' };
    const dance = {
      id: 'dance-pop',
      kind: 'style',
      parent_id: 'pop',
      name_en: 'Dance-pop',
      track_count: 4,
    };
    const kpop = {
      id: 'k-pop',
      kind: 'style',
      parent_id: 'pop',
      name_en: 'K-pop',
      track_count: 11,
    };
    const styles = [
      dance,
      { id: 'missing', name_en: 'J-pop', parent_id: 'pop', track_count: 0 },
      {
        id: 'house',
        name_en: 'House',
        parent_id: 'electronic',
        track_count: 10,
      },
      kpop,
    ];
    const card = (playingGenre, genreStyles = styles) => (
      <YourMixCard
        rankedMoods={[pop]}
        genreStyles={genreStyles}
        onPress={wave}
        onPlayGenre={play}
        playingGenre={playingGenre}
        trackMoodId="rock"
        trackStyle="Punk"
      />
    );
    let tree;
    await act(async () => {
      tree = TestRenderer.create(card());
    });
    const button = () => tree.root.findByProps({ testID: 'your-mix-card' });
    const subtitle = () => caption(tree);
    const menu = () => tree.root.findByType('NativeMenu');
    const choose = (id) =>
      act(async () => {
        await menu().props.onPressAction({ nativeEvent: { event: id } });
      });
    const pill = () => toggleGenre(tree, 'pop');
    expect(tree.root.findAllByType('NativeMenu')).toHaveLength(0);
    act(pill);
    const originalMenu = menu();
    const mixName = tree.root.findByProps({ testID: 'your-mix-genre' });
    expect(subtitle()).toBe('pop mix · All subgenres');
    expect(menu().props.shouldOpenOnLongPress).toBe(false);
    expect(menu().props.actions.map((a) => [a.title, a.state])).toEqual([
      ['All subgenres', 'on'],
      ['K-pop', 'off'],
      ['Dance-pop', 'off'],
    ]);
    expect(button().findAllByType('NativeMenu')).toHaveLength(0);
    await choose('style:dance-pop');
    expect(play).not.toHaveBeenCalled();
    expect(wave).not.toHaveBeenCalled();
    expect(subtitle()).toBe('pop mix · Dance-pop');
    expect(menu()).toBe(originalMenu);
    expect(tree.root.findByProps({ testID: 'your-mix-genre' })).toBe(mixName);
    expect(menu().props.actions[2].state).toBe('on');
    expect(
      tree.root
        .findAllByType(Text)
        .some((t) => t.props.children === 'your mix'),
    ).toBe(true);
    await act(async () => button().props.onPress());
    expect(play).toHaveBeenLastCalledWith({ ...dance, parent: pop });
    act(() => tree.update(card(dance)));
    expect(button().props.accessibilityLabel).toBe('Pause');
    await choose('style:dance-pop');
    await choose('style:house');
    expect(play).toHaveBeenCalledTimes(1);
    play.mockResolvedValueOnce(false);
    await choose('style:k-pop');
    expect(play).toHaveBeenLastCalledWith({ ...kpop, parent: pop });
    expect(subtitle()).toBe('pop mix · Dance-pop');
    await choose('all');
    expect(play).toHaveBeenLastCalledWith({ kind: 'family', id: 'pop' });
    expect(subtitle()).toBe('pop mix · All subgenres');
    expect(menu()).toBe(originalMenu);
    act(() => tree.update(card(null)));
    await choose('style:k-pop');
    const oldAction = menu().props.onPressAction;
    act(() => tree.update(card(null, [dance])));
    expect(subtitle()).toBe('pop mix · All subgenres');
    act(() => oldAction({ nativeEvent: { event: 'style:k-pop' } }));
    expect(subtitle()).toBe('pop mix · All subgenres');
    act(() => tree.update(card(null, [])));
    expect(tree.root.findAllByType('NativeMenu')).toHaveLength(0);
    act(pill);
    expect(subtitle()).toBe('Rock · Punk');
    await act(async () => button().props.onPress());
    expect(wave).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  test('reduced motion updates localized mix labels without sliding them', async () => {
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockResolvedValue(true);
    jest.spyOn(settings, 'getSettings').mockReturnValue({ language: 'ru' });
    const style = {
      id: 'jungle',
      parent_id: 'electronic',
      name_en: 'Jungle',
      name_ru: 'Джангл',
      track_count: 4,
    };
    let tree;
    await act(async () => {
      tree = TestRenderer.create(
        <YourMixCard onPlayGenre={jest.fn()} genreStyles={[style]} />,
      );
    });
    act(() => chooseGenre(tree, 'electronic'));
    const menu = tree.root.findByType('NativeMenu');
    expect(menu.props.actions.map((item) => item.title)).toEqual([
      'Все поджанры',
      'Джангл',
    ]);
    await act(async () =>
      menu.props.onPressAction({ nativeEvent: { event: 'style:jungle' } }),
    );
    for (const testID of [
      'your-mix-genre',
      'your-mix-subgenre',
      'your-mix-subtitle',
      'your-mix-divider',
      'your-mix-chevron',
    ]) {
      const part = tree.root.findByProps({ testID });
      expect(part.props.layout).toBeUndefined();
      expect(part.props.entering).toBeUndefined();
      expect(part.props.exiting).toBeUndefined();
    }
    expect(caption(tree)).toBe('микс · electronic · Джангл');
    act(() => tree.unmount());
  });

  test('renders "your mix" title text matching web design and sketch', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(<YourMixCard onPress={() => {}} />);
    });

    const root = renderer.root;
    const texts = root.findAllByType(Text);
    const hasTitle = texts.some((t) => t.props.children === 'your mix');
    expect(hasTitle).toBe(true);
  });

  test('does not render "tap to play" or "playing" pills for clean sketch look', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(<YourMixCard onPress={() => {}} />);
    });

    const root = renderer.root;
    const texts = root.findAllByType(Text);
    const hasPillText = texts.some(
      (t) =>
        t.props.children === 'tap to play' || t.props.children === 'playing',
    );
    expect(hasPillText).toBe(false);
  });

  test('shows pending playback immediately and shares a rapid double tap', async () => {
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockResolvedValue(true);
    let finish;
    const onPress = jest.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let renderer;
    act(() => {
      renderer = TestRenderer.create(<YourMixCard onPress={onPress} />);
    });
    const button = renderer.root.findByProps({ testID: 'your-mix-card' });
    act(() => {
      button.props.onPress();
      button.props.onPress();
    });
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(button.props.accessibilityState.busy).toBe(true);
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(1);
    await act(async () => finish());
    expect(button.props.disabled).toBe(false);
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(0);
    act(() => renderer.unmount());
  });

  test('the live aurora shows a pending start and buffering without a separate spinner or remount', async () => {
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockResolvedValue(false);
    let finish;
    const start = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const card = (loading) => (
      <PlaybackLoadingContext.Provider value={loading}>
        <YourMixCard onPress={start} />
      </PlaybackLoadingContext.Provider>
    );
    let tree;
    await act(async () => {
      tree = TestRenderer.create(card(false));
    });
    const wave = () =>
      tree.root.findByProps({ testID: 'your-mix-aurora-motion' });
    const surface = wave();
    const button = tree.root.findByProps({ testID: 'your-mix-card' });
    act(() => surface.props.onReady());
    expect(wave().props.loading).toBe(false);
    act(() => {
      button.props.onPress();
    });
    expect(wave().props.loading).toBe(true);
    expect(tree.root.findAllByType(ActivityIndicator)).toHaveLength(0);
    act(() => tree.update(card(true)));
    await act(async () => finish());
    expect(wave().props.loading).toBe(true);
    expect(button.props.accessibilityState).toEqual({
      busy: true,
      disabled: false,
    });
    act(() => tree.update(card(false)));
    expect(wave().props.loading).toBe(false);
    expect(button.props.accessibilityState.busy).toBe(false);
    expect(wave()).toBe(surface);
    act(() => tree.unmount());
  });

  test.each(['electronic', 'hip-hop', 'pop', 'ambient', 'latin'])(
    'selects %s without starting playback, then toggles back to your mix',
    async (id) => {
      const play = jest.fn();
      const start = jest.fn();
      let tree;
      await act(async () => {
        tree = TestRenderer.create(
          <YourMixCard onPress={start} onPlayGenre={play} />,
        );
      });
      const pill = () => other(tree);
      const hero = () => tree.root.findByProps({ testID: 'your-mix-card' });
      act(() => toggleGenre(tree, id));
      expect(pill().props.accessibilityState.selected).toBe(true);
      expect(
        tree.root
          .findAllByType(Text)
          .some((t) => t.props.children === 'your mix'),
      ).toBe(true);
      expect(play).not.toHaveBeenCalled();
      await act(async () => hero().props.onPress());
      expect(play).toHaveBeenCalledWith({ kind: 'family', id });
      expect(start).not.toHaveBeenCalled();
      act(() => toggleGenre(tree, id));
      expect(pill().props.accessibilityState.selected).toBe(false);
      await act(async () => hero().props.onPress());
      expect(start).toHaveBeenCalledTimes(1);
      act(() => tree.unmount());
    },
  );

  test('keeps a personalized genre playable across ranking changes and clears it when unavailable', async () => {
    const play = jest.fn();
    const rock = { id: 'rock', name_en: 'Rock', kind: 'family' };
    const defaults = ['electronic', 'hip-hop', 'pop', 'ambient', 'latin'].map(
      (id) => ({ id }),
    );
    const render = (rankedMoods) => (
      <YourMixCard
        onPress={jest.fn()}
        onPlayGenre={play}
        rankedMoods={rankedMoods}
      />
    );
    let tree;
    await act(async () => {
      tree = TestRenderer.create(render([rock, ...defaults]));
    });
    act(() => chooseGenre(tree, 'rock'));
    act(() => tree.update(render([...defaults, rock])));
    expect(other(tree).props.accessibilityState.selected).toBe(true);
    await act(async () =>
      tree.root.findByProps({ testID: 'your-mix-card' }).props.onPress(),
    );
    expect(play).toHaveBeenCalledWith({ kind: 'family', id: 'rock' });
    act(() => tree.update(render([])));
    expect(other(tree).props.accessibilityState.selected).toBe(false);
    expect(
      tree.root
        .findAllByType(Text)
        .some((node) => node.props.children === 'your mix'),
    ).toBe(true);
    act(() => tree.unmount());
  });
});

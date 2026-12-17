import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, Animated, AppState, StyleSheet, Switch, Text, Alert, TouchableOpacity } from 'react-native';
import { clearOrdinaryAudioCache } from '../../../offline/availability';
import { getOfflineSession } from '../../../offline/session';
import { removeLocalProfile } from '../../../offline/profileRemoval';
jest.mock('../../../offline/session', () => ({ getOfflineSession: jest.fn() }));
jest.mock('../../../offline/profileRemoval', () => ({ removeLocalProfile: jest.fn() }));
jest.mock('../../../offline/availability', () => ({
  clearOrdinaryAudioCache: jest.fn(),
}));
import SettingsScreen from '../SettingsScreen';
import AppearanceScreen from '../AppearanceScreen';
import {
  getSettings,
  t,
  updateSetting,
} from '../../../shared/storage/settings';

jest.mock('../../../shared/api/api', () => ({
  loginWithCode: jest.fn(),
  loginWithPassword: jest.fn(),
  logout: jest.fn(),
  setServerUrl: jest.fn(),
}));

jest.mock('@expo/vector-icons', () => ({
  Ionicons: 'Ionicons',
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

describe('SettingsScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Both APIs are mocks in the Expo preset. Restore their return values
    // for every render so tests can run in any order.
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    jest.spyOn(AppState, 'addEventListener').mockImplementation(() => ({ remove: jest.fn() }));
  });

  afterEach(() => jest.restoreAllMocks());

  test.each(['en', 'ru'])('genre mix end options use translated text and VoiceOver labels in %s', async language => {
    const previous = getSettings();
    let tree;
    try {
      await updateSetting('language', language);
      await act(async () => { tree = TestRenderer.create(<SettingsScreen navigation={{}} />); });
      const texts = tree.root.findAllByType(Text).map(node => node.props.children);
      expect(texts).not.toContainEqual(expect.stringMatching(/^genreMixEnd/));
      for (const mode of ['Suggest', 'Parent', 'Stop']) {
        const label = t('genreMixEnd' + mode, language);
        expect(texts).toContain(label);
        const button = tree.root.findAllByType(TouchableOpacity)
          .find(node => node.props.accessibilityLabel === label);
        expect(button.props.accessibilityRole).toBe('radio');
        await act(async () => button.props.onPress());
        expect(getSettings().genreMixEndMode).toBe(mode.toLowerCase());
        expect(button.props.accessibilityState.selected).toBe(true);
      }
    } finally {
      await act(async () => tree?.unmount());
      await updateSetting('genreMixEndMode', previous.genreMixEndMode);
      await updateSetting('language', previous.language);
    }
  });

  test('profile and storage rows open their own routes and Back returns to the previous screen', async () => {
    const navigation = { navigate: jest.fn(), goBack: jest.fn() };
    let tree;
    await act(async () => {
      tree = TestRenderer.create(
        <SettingsScreen
          navigation={navigation}
          currentUser={{ username: 'listener' }}
        />,
      );
    });
    for (const [label, route] of [
      ['listener', 'Account'],
      [t('offlineTitle'), 'OfflineSettings'],
      [t('appearance'), 'Appearance'],
    ]) {
      const row = tree.root
        .findAllByType(TouchableOpacity)
        .find((button) =>
          button
            .findAllByType(Text)
            .some((node) => node.props.children === label),
        );
      row.props.onPress();
      expect(navigation.navigate).toHaveBeenLastCalledWith(route);
    }
    tree.root.findByProps({ accessibilityLabel: 'Back' }).props.onPress();
    expect(navigation.goBack).toHaveBeenCalled();
    await act(async () => tree.unmount());
  });
  test('previews, cancels and saves a custom accent picked from the spectrum', async () => {
    const original = getSettings().accentColor;
    let tree;
    await act(async () => {
      tree = TestRenderer.create(
        <SettingsScreen navigation={{ goBack: jest.fn() }} />,
      );
    });
    const button = (label) =>
      tree.root
        .findAllByType(TouchableOpacity)
        .find(
          (node) =>
            node.props.accessibilityLabel === label ||
            node
              .findAllByType(Text)
              .some((text) => text.props.children === label),
        );
    const pickCyan = async () => {
      await act(async () => button('Custom color').props.onPress());
      const field = tree.root.findByProps({
        accessibilityLabel: 'Hue and saturation',
      });
      await act(async () =>
        field.props.onLayout({
          nativeEvent: { layout: { width: 200, height: 100 } },
        }),
      );
      await act(async () =>
        field.props.onResponderGrant({
          nativeEvent: { locationX: 100, locationY: 0 },
        }),
      );
      await act(async () => field.props.onResponderRelease());
    };
    await pickCyan();
    await act(async () => button('Cancel').props.onPress());
    expect(getSettings().accentColor).toBe(original);
    await pickCyan();
    await act(async () => button('Done').props.onPress());
    expect(getSettings().accentColor).toBe('#00FFFF');
    expect(button('Custom color').props.accessibilityState).toEqual({
      expanded: false,
      selected: true,
    });
    await act(async () => tree.unmount());
    await updateSetting('accentColor', original);
  });

  test.each(['en', 'ru'])('Appearance switches tab styles live in %s', async language => {
    const previous = getSettings();
    let screen;
    try {
      await updateSetting('language', language);
      await updateSetting('tabBarStyle', 'fade');
      await act(async () => { screen = TestRenderer.create(<AppearanceScreen />); });
      const radio = key => screen.root.findAllByType(TouchableOpacity)
        .find(node => node.props.accessibilityLabel === t(key, language)).props;
      expect(radio('tabBarFade')).toMatchObject({
        accessibilityRole: 'radio', accessibilityState: { checked: true },
        accessibilityHint: t('tabBarFadeDescription', language),
      });
      expect(radio('tabBarPill').accessibilityState.checked).toBe(false);
      await act(async () => radio('tabBarPill').onPress());
      expect(getSettings().tabBarStyle).toBe('pill');
      expect(radio('tabBarPill').accessibilityState.checked).toBe(true);
      expect(radio('tabBarFade').accessibilityState.checked).toBe(false);
      expect(screen.root.findByProps({ children: t('tabBarPillDescription', language) })).toBeTruthy();
      await act(async () => radio('tabBarFade').onPress());
      expect(getSettings().tabBarStyle).toBe('fade');
    } finally {
      await act(async () => screen?.unmount());
      await updateSetting('tabBarStyle', previous.tabBarStyle);
      await updateSetting('language', previous.language);
    }
  });

  test('Appearance toggles accent colors for mix covers independently of lyrics', async () => {
    const { accentMixCovers, smoothLyricScroll } = getSettings();
    let screen;
    try {
      await act(async () => { screen = TestRenderer.create(<AppearanceScreen />); });
      const toggle = () => screen.root.findByType(Switch).props;
      expect(toggle().accessibilityLabel).toBe(t('accentMixCovers'));
      expect(toggle().value).toBe(false);
      await act(async () => toggle().onValueChange(true));
      expect(toggle().value).toBe(true);
      expect(getSettings()).toMatchObject({ accentMixCovers: true, smoothLyricScroll });
    } finally {
      await act(async () => screen?.unmount());
      await updateSetting('accentMixCovers', accentMixCovers);
    }
  });

  test('Appearance shows the saved animation and switches between both choices', async () => {
    const previous = getSettings().smoothLyricScroll;
    await updateSetting('smoothLyricScroll', true);
    const navigation = { navigate: jest.fn(), goBack: jest.fn() };
    let screen;
    try {
      await act(async () => {
        screen = TestRenderer.create(<AppearanceScreen navigation={navigation} />);
      });
      const option = (key) => screen.root.findAllByType(TouchableOpacity)
        .find(button => button.props.accessibilityLabel === t(key));
      expect(option('lyricsMotionSmooth').props.accessibilityState.checked).toBe(true);
      expect(option('lyricsMotionWave').props.accessibilityState.checked).toBe(false);

      await act(async () => option('lyricsMotionWave').props.onPress());
      expect(getSettings().smoothLyricScroll).toBe(false);
      expect(option('lyricsMotionWave').props.accessibilityState.checked).toBe(true);
      expect(option('lyricsMotionSmooth').props.accessibilityState.checked).toBe(false);
      await act(async () => option('lyricsMotionSmooth').props.onPress());
      expect(getSettings().smoothLyricScroll).toBe(true);
      screen.root.findByProps({ accessibilityLabel: t('back') }).props.onPress();
      expect(navigation.goBack).toHaveBeenCalled();
    } finally {
      await act(async () => screen?.unmount());
      await updateSetting('smoothLyricScroll', previous);
    }
  });

  test('Appearance uses the current palette color for the selected preview', async () => {
    const { accentColor, smoothLyricScroll } = getSettings();
    let screen;
    try {
      await updateSetting('smoothLyricScroll', false);
      await updateSetting('accentColor', '#FF7A38');
      await act(async () => {
        screen = TestRenderer.create(<AppearanceScreen />);
      });
      const title = key => screen.root.findAllByType(Text).find(node => node.props.children === t(key));
      const styles = node => StyleSheet.flatten(node.props.style);
      expect(styles(title('lyricsMotionWave').parent).backgroundColor).toBe('#FF7A38');
      expect(styles(title('lyricsMotionSmooth').parent).backgroundColor).toBeUndefined();

      await act(async () => updateSetting('accentColor', '#181814'));
      expect(styles(title('lyricsMotionWave').parent).backgroundColor).toBe('#181814');
      expect(styles(title('lyricsMotionWave')).color).toBe('#FFF');
    } finally {
      await act(async () => screen?.unmount());
      await updateSetting('accentColor', accentColor);
      await updateSetting('smoothLyricScroll', smoothLyricScroll);
    }
  });

  test.each([false, true])('plays one step per tap and respects Reduce Motion (%s)', async (reduced) => {
    const previous = getSettings().smoothLyricScroll;
    AccessibilityInfo.isReduceMotionEnabled.mockResolvedValue(reduced);
    const animations = [];
    const play = jest.spyOn(Animated, 'timing').mockImplementation(() => {
      const animation = { start: jest.fn(), stop: jest.fn() };
      animations.push(animation);
      return animation;
    });
    let onBlur;
    const unsubscribe = jest.fn();
    const navigation = {
      addListener: jest.fn((event, listener) => {
        expect(event).toBe('blur');
        onBlur = listener;
        return unsubscribe;
      }),
    };
    const appState = AppState.addEventListener;
    let screen;
    try {
      await updateSetting('smoothLyricScroll', false);
      await act(async () => {
        screen = TestRenderer.create(<AppearanceScreen navigation={navigation} />);
      });
      const option = key => screen.root.findAllByType(TouchableOpacity)
        .find(button => button.props.accessibilityLabel === t(key));
      const tap = key => act(async () => option(key).props.onPress());
      const strokes = key => option(key).findAllByType(Animated.View)
        .map(node => StyleSheet.flatten(node.props.style))
        .filter(style => typeof style?.width === 'string');
      const widths = key => strokes(key).map(style => style.width);
      const visible = key => strokes(key).map(style => ({
        width: style.width,
        y: style.transform[0].translateY.__getValue(),
        alpha: style.opacity.__getValue(),
      })).filter(line => line.alpha > 0);
      const advance = async (index, key) => {
        const [clock, { toValue }] = play.mock.calls[index];
        const entering = () => strokes(key).at(-1).opacity.__getValue();
        const outgoing = () => strokes(key)[1].opacity.__getValue();
        expect(entering()).toBe(0);
        expect(outgoing()).toBeGreaterThan(0);
        act(() => clock.setValue(toValue));
        expect(entering()).toBeGreaterThan(0);
        expect(outgoing()).toBe(0);
        const endFrame = visible(key);
        const interpolations = strokes(key).slice(1).map(style => style.opacity);
        await act(async () => animations[index].start.mock.calls[0][0]({ finished: true }));
        expect(visible(key)).toEqual(endFrame);
        expect(strokes(key).slice(0, -1).map(style => style.opacity)).toEqual(interpolations);
        return endFrame;
      };
      const wave = 'lyricsMotionWave';
      const smooth = 'lyricsMotionSmooth';
      const originalWave = widths(wave);
      const originalSmooth = widths(smooth);
      expect(originalWave).toHaveLength(8);
      expect(originalSmooth).toHaveLength(8);
      expect(play).not.toHaveBeenCalled();

      await tap(wave);
      await tap(wave);
      expect(play).toHaveBeenCalledTimes(reduced ? 0 : 1);
      if (!reduced) {
        await advance(0, wave);
        expect(widths(wave).slice(0, -1)).toEqual(originalWave.slice(1));
        expect(widths(smooth)).toEqual(originalSmooth);
        expect(play).toHaveBeenCalledTimes(1);
      }

      await tap(smooth);
      expect(getSettings().smoothLyricScroll).toBe(true);
      expect(play).toHaveBeenCalledTimes(reduced ? 0 : 2);
      if (!reduced) {
        await act(async () => onBlur());
        expect(animations[1].stop).toHaveBeenCalledTimes(1);
        expect(widths(smooth)).toEqual(originalSmooth);
        await tap(smooth);
        const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')[1];
        await act(async () => onAppStateChange('background'));
        expect(animations[2].stop).toHaveBeenCalledTimes(1);
        await tap(smooth);
        const endFrame = await advance(3, smooth);
        expect(widths(smooth).slice(0, -1)).toEqual(originalSmooth.slice(1));
        await tap(smooth);
        expect(play.mock.calls[4][1].toValue).toBe(2);
        expect(visible(smooth)).toEqual(endFrame);
      }
      await act(async () => screen.unmount());
      screen = null;
      if (!reduced) expect(animations[4].stop).toHaveBeenCalledTimes(1);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => screen?.unmount());
      play.mockRestore();
      await updateSetting('smoothLyricScroll', previous);
    }
  });

  test('renders Sound Check setting in Audio & Playback section and allows toggling', async () => {
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SettingsScreen
          navigation={{ navigate: jest.fn(), goBack: jest.fn() }}
          currentUser={null}
        />,
      );
    });

    // Check that sectionAudio and soundCheck labels are rendered
    const textInstances = renderer.root.findAllByType(Text);
    const audioSectionFound = textInstances.some(
      (node) => node.props.children === t('sectionAudio').toUpperCase(),
    );
    expect(audioSectionFound).toBe(true);

    const soundCheckLabelFound = textInstances.some(
      (node) => node.props.children === t('soundCheck'),
    );
    expect(soundCheckLabelFound).toBe(true);

    // Find the Switch component for Sound Check
    const switches = renderer.root.findAllByType(Switch);
    expect(switches.length).toBeGreaterThanOrEqual(1);

    const soundCheckSwitch = switches.find(node => node.props.accessibilityLabel === t('soundCheck'));
    // By default soundCheck is true
    expect(soundCheckSwitch.props.value).toBe(true);

    // Toggle switch to false
    await act(async () => {
      soundCheckSwitch.props.onValueChange(false);
    });

    expect(getSettings().soundCheck).toBe(false);

    // Toggle switch back to true
    await act(async () => {
      soundCheckSwitch.props.onValueChange(true);
    });

    expect(getSettings().soundCheck).toBe(true);
  });
  test.each([
    ['removed', 'profileRemoved'],
    ['partial', 'profileRemovalPartial'],
    ['changed', 'profileChanged'],
    ['busy', 'profileBusy'],
  ])('profile deletion requires confirmation and reports %s', async (status, message) => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const session = { owner: { origin: 'https://library.test', userId: '4' }, activationId: 'first' };
    getOfflineSession.mockReturnValue(session);
    removeLocalProfile.mockResolvedValueOnce({ status, logout: status === 'removed' ? 'pending' : undefined });
    let tree;
    await act(async () => {
      tree = TestRenderer.create(
        <SettingsScreen navigation={{ goBack: jest.fn() }} currentUser={{ id: 4, username: 'Listener' }} />,
      );
    });
    try {
      const control = tree.root.findAllByType(TouchableOpacity)
        .find(node => node.findAllByProps({ children: t('removeLocalProfile') }).length);
      act(() => control.props.onPress());
      const [, prompt, buttons] = alert.mock.calls[0];
      expect(prompt).toContain('Listener');
      expect(prompt).toContain(session.owner.origin);
      expect(prompt).toMatch(/Unsynced changes will be lost/);
      expect(buttons.find(button => button.style === 'cancel').onPress).toBeUndefined();
      expect(removeLocalProfile).not.toHaveBeenCalled();
      await act(async () => buttons.find(button => button.style === 'destructive').onPress());
      expect(removeLocalProfile).toHaveBeenCalledWith(session);
      expect(clearOrdinaryAudioCache).not.toHaveBeenCalled();
      expect(alert.mock.calls[1][1]).toContain(t(message));
      if (status === 'removed') expect(alert.mock.calls[1][1]).toContain(t('logoutPending'));
    } finally {
      alert.mockRestore();
      act(() => tree.unmount());
    }
  });

  test.each([
    ['complete', { freedBytes: 5000, failedFiles: 0 }, t('cacheCleared')],
    ['busy', { freedBytes: 0, failedFiles: 0, skippedFiles: 1 }, t('cacheBusy')],
    [
      'partial',
      { freedBytes: 5000, failedFiles: 1 },
      'Cache partially cleared',
    ],
    [
      'no space freed',
      { freedBytes: 0, failedFiles: 1 },
      'Could not clear cache',
    ],
    [
      'absent files',
      { freedBytes: 0, failedFiles: 0 },
      t('cacheCleared'),
    ],
    ['error', null, 'Could not clear cache'],
  ])(
    'cache confirmation reports the %s result',
    async (_scenario, result, message) => {
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      if (result) clearOrdinaryAudioCache.mockResolvedValueOnce(result);
      else
        clearOrdinaryAudioCache.mockRejectedValueOnce(new Error('disk error'));
      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <SettingsScreen
            navigation={{ navigate: jest.fn(), goBack: jest.fn() }}
          />,
        );
      });
      const label = renderer.root
        .findAllByType(Text)
        .find((node) => node.props.children === t('clearCache'));
      let control = label.parent;
      while (control && typeof control.props.onPress !== 'function')
        control = control.parent;
      expect(control).toBeTruthy();
      await act(async () => control.props.onPress());
      const confirm = alert.mock.calls[0][2].find(
        (button) => button.style === 'destructive',
      );
      expect(clearOrdinaryAudioCache).not.toHaveBeenCalled();
      await act(async () => {
        await confirm.onPress();
      });
      expect(clearOrdinaryAudioCache).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[1][1]).toBe(message);
      alert.mockRestore();
      await act(async () => renderer.unmount());
    },
  );
});

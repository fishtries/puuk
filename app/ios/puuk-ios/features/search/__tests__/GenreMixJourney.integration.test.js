import React, { useState } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { TouchableOpacity, View } from 'react-native';
import SearchScreen from '../SearchScreen';
import { GenreMixFamilyScreen, GenreMixStylesScreen, GenreMixStyleScreen } from '../GenreMixScreens';
import { SearchHistoryProvider } from '../useSearchHistory';

jest.mock('../../../shared/api/api', () => ({ SERVER_URL: 'https://puuk.app', authFetch: jest.fn() }));
jest.mock('../../../shared/storage/settings', () => ({ getSettings: () => ({ language: 'en', accentColor: '#FFDAB9' }), addSettingsListener: () => () => {} }));
jest.mock('../../../shared/localization/useLanguage', () => ({ useTranslation: () => (key) => key }));
jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');
jest.mock('react-native', () => {
  const native = jest.requireActual('react-native');
  return Object.create(native, {
    Platform: { value: { ...native.Platform, OS: 'ios', Version: '26.0' } },
  });
});
jest.mock('expo', () => {
  const expo = jest.requireActual('expo');
  return {
    ...expo,
    requireOptionalNativeModule: name => name === 'ExpoUI' ? {} : expo.requireOptionalNativeModule(name),
  };
});
jest.mock('@expo/ui/swift-ui', () => ({
  Host: 'SwiftUIHost',
  Button: 'SwiftUIButton',
}));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }));
jest.mock('../historyStorage', () => ({ getItemAsync: jest.fn().mockResolvedValue(null), setItemAsync: jest.fn().mockResolvedValue(undefined) }));
jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  const noAnimation = { duration: () => ({ delay: () => ({}) }), delay: () => ({ duration: () => ({}) }), springify: () => ({}) };
  return { __esModule: true, default: { createAnimatedComponent: Component => Component, View }, FadeIn: noAnimation, FadeOut: noAnimation, FadeInDown: noAnimation, FadeInRight: noAnimation, LinearTransition: noAnimation };
});

const family = { kind: 'family', id: 'electronic', name_ru: 'Электроника', name_en: 'Electronic', aliases: [], track_count: 3, parent_id: null };
const style = { kind: 'style', id: 'jungle', name_ru: 'Джангл', name_en: 'Jungle', aliases: ['джангл'], track_count: 2, parent_id: 'electronic' };
const catalog = { version: 'g6', families: [family], styles: [style], memberships: { A: ['jungle'], B: ['jungle'], C: ['house'] } };

function Journey({ trace, onPlay }) {
  const [stack, setStack] = useState([{ name: 'Search' }]);
  const route = stack[stack.length - 1];
  const navigation = {
    navigate(name, params) { trace.push(`navigate:${name}`); setStack(current => [...current, { name, params }]); },
    goBack() { trace.push('back'); setStack(current => current.slice(0, -1)); },
    getParent() { return { navigate: (name, params) => navigation.navigate(name, params) }; },
    isFocused: () => true,
    addListener: () => () => {},
  };
  const onOpenGenre = item => navigation.getParent().navigate(item.kind === 'style' ? 'GenreStyle' : 'GenreFamily',
    item.kind === 'style' ? { style: item, parent: family } : { family: item });
  if (route.name === 'Search') return <SearchHistoryProvider userId={1} serverUrl="https://puuk.app"><SearchScreen navigation={navigation} genreCatalog={catalog} onOpenGenre={onOpenGenre} isFocused /></SearchHistoryProvider>;
  if (route.name === 'GenreFamily') return <GenreMixFamilyScreen route={route} catalog={catalog} onBack={navigation.goBack}
    onOpenStyles={item => navigation.navigate('GenreStyles', { family: item })} onPlay={onPlay} />;
  if (route.name === 'GenreStyles') return <GenreMixStylesScreen route={route} catalog={catalog} onBack={navigation.goBack}
    onOpenStyle={item => navigation.navigate('GenreStyle', { style: item, parent: family })} />;
  return <GenreMixStyleScreen route={route} onBack={navigation.goBack} onPlay={onPlay} />;
}

test('records Search → family → styles → style → Play → Back with rendered screens', async () => {
  const trace = [];
  const onPlay = jest.fn(scope => trace.push(`play:${scope.id}`));
  let renderer;
  await act(async () => { renderer = TestRenderer.create(<Journey trace={trace} onPlay={onPlay} />); });
  const electronic = renderer.root.findByProps({ accessibilityLabel: 'Electronic' });
  const measure = jest.spyOn(View.prototype, 'measureInWindow')
    .mockImplementation(callback => callback(0, 0, 0, 0));
  act(() => electronic.props.onPress());
  measure.mockRestore();
  expect(renderer.root.findAllByProps({ children: 'trackCount' })).toHaveLength(0);
  act(() => renderer.root.findByProps({ accessibilityLabel: 'genreMixStylesLink' }).props.onPress());
  expect(renderer.root.findAllByProps({ children: 'Jungle' }).length).toBeGreaterThan(0);
  expect(renderer.root.findAllByProps({ children: 'trackCount' }).length).toBeGreaterThan(0);
  act(() => renderer.root.findAllByType(TouchableOpacity).find(node => node.findAllByProps({ children: 'Jungle' }).length).props.onPress());
  const play = renderer.root.findByType('SwiftUIButton');
  expect(play.props.systemImage).toBe('play.fill');
  expect(play.props.modifiers).toEqual(expect.arrayContaining([
    expect.objectContaining({ $type: 'buttonStyle', style: 'glass' }),
  ]));
  expect(renderer.root.findAllByProps({ children: 'trackCount' }).length).toBeGreaterThan(0);
  act(() => play.props.onPress());
  act(() => renderer.root.findByProps({ accessibilityLabel: 'back' }).props.onPress());
  expect(renderer.root.findAllByProps({ children: 'Jungle' }).length).toBeGreaterThan(0);
  expect(trace).toEqual(['navigate:GenreFamily', 'navigate:GenreStyles', 'navigate:GenreStyle', 'play:jungle', 'back']);
  expect(onPlay).toHaveBeenCalledWith({ ...style, parent: family });
  act(() => renderer.unmount());
  console.log('GENRE_MIX_RENDERER_TRACE ' + JSON.stringify(trace));
});

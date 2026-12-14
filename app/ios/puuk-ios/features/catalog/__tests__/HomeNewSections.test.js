import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { getSettings, updateSetting } from '../../../shared/storage/settings';
import { Text } from 'react-native';
import CuratedForYouSection, { selectCuratedArtwork } from '../CuratedForYouSection';
import PinnedShelfSection from '../PinnedShelfSection';
import FromTheVaultSection from '../FromTheVaultSection';
import { selectFallbackVaultTracks } from '../../../shared/api/homeSections';

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');

jest.mock('react-native-reanimated', () => {
  const { View, Text } = require('react-native');
  return {
    __esModule: true,
    default: {
      createAnimatedComponent: (Comp) => Comp,
      View,
      Text,
    },
    useReducedMotion: () => false,
    FadeInRight: {
      delay: () => ({
        duration: () => ({}),
      }),
    },
  };
});

jest.mock('expo-haptics', () => ({
  selectionAsync: jest.fn().mockResolvedValue(undefined),
  impactAsync: jest.fn().mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Medium: 'medium' },
}));

describe('CuratedForYouSection', () => {
  const mockSections = [
    {
      id: 'genre-ambient',
      genre: 'Ambient',
      title: 'Ambient for you',
      tracks: [{ id: 'a1', title: 'Drift', artist: 'Kiasmos' }],
    },
    {
      id: 'genre-electronic',
      genre: 'Electronic',
      title: 'Electronic for you',
      tracks: [{ id: 'e1', title: 'Pulse', artist: 'Four Tet' }],
    },
    {
      id: 'genre-unknown',
      genre: 'Experimental',
      title: 'Experimental for you',
      tracks: [{ id: 'x1', title: 'Noise', artist: 'Arca' }],
    },
  ];

  test('returns null when sections array is empty', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(<CuratedForYouSection sections={[]} />);
    });
    expect(renderer.toJSON()).toBeNull();
  });

  test('reserves the specific artwork even when broad families or unknown genres come first', () => {
    const genres = ['Experimental', 'Hip Hop', 'Cloud Rap', 'Trap', 'Breakbeat', 'Liquid DnB', 'D&B', 'Jungle', 'Hyperpop', 'Pop'];
    const keys = selectCuratedArtwork(genres.map(genre => ({ genre })));
    expect(new Set(keys).size).toBe(genres.length);
    expect(keys.slice(1)).toEqual([
      'hip-hop', 'cloud-rap', 'trap', 'breakbeat', 'liquid-dnb', 'drum-and-bass', 'jungle', 'hyperpop', 'pop',
    ]);
  });

  test('mounted mix cards follow the switch and subsequent accent changes', async () => {
    const { accentColor, accentMixCovers } = getSettings();
    let screen;
    try {
      await act(async () => {
        screen = TestRenderer.create(<CuratedForYouSection sections={mockSections} />);
      });
      const source = () => screen.root.findByProps({ testID: 'curated-mix-artwork-genre-ambient' }).props.source;
      const original = require('../../../assets/curated/ambient.jpg');
      expect(source()).toBe(original);
      await act(async () => updateSetting('accentMixCovers', true));
      const peach = source();
      expect(peach.uri.startsWith('data:image/gif;base64,')).toBe(true);
      await act(async () => updateSetting('accentColor', '#007AFF'));
      expect(source().uri !== peach.uri).toBe(true);
      await act(async () => updateSetting('accentMixCovers', false));
      expect(source()).toBe(original);
    } finally {
      await act(async () => screen?.unmount());
      await updateSetting('accentColor', accentColor);
      await updateSetting('accentMixCovers', accentMixCovers);
    }
  });

  test('assigns distinct artwork to each curated card', () => {
    const arts = selectCuratedArtwork(mockSections);
    expect(arts).toHaveLength(3);
    expect(new Set(arts).size).toBe(3);
  });

  test('renders lowercase titles, personalized mix subtitle, and triggers play/open', () => {
    const navigate = jest.fn();
    const onPlayTrackList = jest.fn();

    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <CuratedForYouSection
          sections={mockSections}
          navigation={{ navigate }}
          onPlayTrackList={onPlayTrackList}
        />,
      );
    });

    const root = renderer.root;
    const texts = root.findAllByType(Text).map((t) => t.props.children);
    expect(texts).toContain('curated for you');
    expect(texts).toContain('handpicked for your taste');
    expect(texts).toContain('ambient mix');
    expect(texts).toContain('electronic mix');
    expect(texts).toContain('personalized mix');

    act(() => {
      root
        .findByProps({ testID: 'curated-mix-play-genre-ambient' })
        .props.onPress({ stopPropagation: jest.fn() });
    });
    expect(onPlayTrackList).toHaveBeenCalledWith(mockSections[0].tracks, 0);

    act(() => {
      root.findByProps({ testID: 'curated-mix-card-genre-ambient' }).props.onPress();
    });
    expect(navigate).toHaveBeenCalledWith(
      'Playlist',
      expect.objectContaining({
        playlistId: 'genre-ambient',
        genreMix: expect.objectContaining({ coverKey: 'ambient' }),
        tracks: mockSections[0].tracks,
        isReadOnly: true,
      }),
    );
  });
});

describe('PinnedShelfSection', () => {
  test('renders favorites, offline, and bot imports cards with counts', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <PinnedShelfSection
          favoritesCount={259}
          offlineCount={261}
          botImportsCount={112}
          navigation={{ navigate: jest.fn() }}
        />,
      );
    });

    const texts = renderer.root.findAllByType(Text).map((t) => t.props.children);
    expect(texts).toContain('pinned');
    expect(texts).toContain('your go-to shelf');
    expect(texts).toContain('favorites');
    expect(texts).toContain('259 tracks');
    expect(texts).toContain('offline');
    expect(texts).toContain('261 tracks');
    expect(texts).toContain('bot imports');
    expect(texts).toContain('112 tracks');
  });
});

describe('FromTheVaultSection & fallback selection', () => {
  test('returns null when tracks is empty and not loading', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <FromTheVaultSection tracks={[]} isLoading={false} />,
      );
    });
    expect(renderer.toJSON()).toBeNull();
  });

  test('renders skeleton when loading with empty tracks', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <FromTheVaultSection tracks={[]} isLoading={true} />,
      );
    });
    expect(
      renderer.root.findByProps({ testID: 'from-the-vault-skeleton' }),
    ).toBeTruthy();
  });

  test('selectFallbackVaultTracks excludes recent tracks and dislikes and alternates artists', () => {
    const recent = [{ id: 't1', title: 'Recent', artist: 'A' }];
    const favorites = [
      { id: 't1', title: 'Recent', artist: 'A' },
      { id: 't2', title: 'Fav 2', artist: 'Aphex Twin' },
      { id: 't3', title: 'Fav 3', artist: 'Aphex Twin' },
      { id: 't4', title: 'Fav 4', artist: 'Wilkinson' },
      { id: 't5', title: 'Disliked', artist: 'Bad' },
    ];
    const history = [
      { id: 't6', title: 'Old History', artist: 'Burial' },
    ];

    const picked = selectFallbackVaultTracks({
      favorites,
      history,
      recentTracks: recent,
      dislikes: new Set(['t5']),
      limit: 4,
    });

    const ids = picked.map((t) => t.id);
    expect(ids).not.toContain('t1');
    expect(ids).not.toContain('t5');
    expect(ids).toEqual(['t4', 't3', 't6', 't2']);
  });
});

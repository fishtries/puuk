import React from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import SearchBar, { SEARCH_BAR_METRICS } from '../SearchBar';

describe('SearchBar', () => {
  it('renders unified dimensions, dark keyboard, and clear button only with text', async () => {
    const onChangeText = jest.fn();
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchBar
          value=""
          onChangeText={onChangeText}
          placeholder="Search your library"
        />,
      );
    });

    const input = renderer.root.findByType(TextInput);
    const inputStyle = StyleSheet.flatten(input.props.style);
    expect(input.props.keyboardAppearance).toBe('dark');
    expect(input.props.clearButtonMode).toBe('never');
    expect(input.props.placeholderTextColor).toBe(SEARCH_BAR_METRICS.placeholderColor);
    expect(inputStyle.minHeight).toBe(SEARCH_BAR_METRICS.height);
    expect(inputStyle.fontSize).toBe(SEARCH_BAR_METRICS.fontSize);
    expect(renderer.root.findAllByType(TouchableOpacity)).toHaveLength(0);

    await act(async () => {
      renderer.update(
        <SearchBar
          value="ambient"
          onChangeText={onChangeText}
          placeholder="Search your library"
        />,
      );
    });

    const clearBtn = renderer.root.findByProps({ accessibilityLabel: 'Clear search' });
    act(() => clearBtn.props.onPress());
    expect(onChangeText).toHaveBeenCalledWith('');

    await act(async () => renderer.unmount());
  });

  it('supports custom onClear and optional cancel action', async () => {
    const onClear = jest.fn();
    const onCancel = jest.fn();
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchBar
          value="rock"
          onChangeText={jest.fn()}
          onClear={onClear}
          placeholder="Tracks, artists, albums..."
          showCancel
          onCancel={onCancel}
          accentColor="#A0E7E5"
        />,
      );
    });

    const clearBtn = renderer.root.findByProps({ accessibilityLabel: 'Clear search' });
    act(() => clearBtn.props.onPress());
    expect(onClear).toHaveBeenCalledTimes(1);

    const cancelBtn = renderer.root.findByProps({ accessibilityLabel: 'Cancel' });
    expect(StyleSheet.flatten(cancelBtn.findByType(Text).props.style).color).toBe('#A0E7E5');
    act(() => cancelBtn.props.onPress());
    expect(onCancel).toHaveBeenCalledTimes(1);

    await act(async () => renderer.unmount());
  });
});

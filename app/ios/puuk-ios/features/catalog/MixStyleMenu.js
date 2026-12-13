import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActionSheetIOS, Platform, Pressable, StyleSheet, View } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { useTranslation } from '../../shared/localization/useLanguage';

// Expo UI provides a tap-triggered system menu in Expo Go and in the iOS app.
const MenuView = Platform.OS === 'ios' && requireOptionalNativeModule('ExpoUI')
  ? require('@expo/ui/community/menu').MenuView
  : null;

export default function MixStyleMenu({ options, selectedId, onSelect, disabled, subtitle }) {
  const translate = useTranslation();
  const [size, setSize] = useState(null);
  const title = translate('genreMixChooseStyle');
  const actions = useMemo(() => [
    { id: 'all', title: translate('genreMixAllStyles'), state: selectedId ? 'off' : 'on' },
    ...options.map(({ id, label }) => ({
      id: 'style:' + id, title: label, state: id === selectedId ? 'on' : 'off',
    })),
  ], [translate, options, selectedId]);

  // An iOS sheet can outlive a change of account, genre or offline catalog.
  const handler = useRef(null);
  useEffect(() => {
    handler.current = (id) => {
      if (disabled) return;
      const index = actions.findIndex(item => item.id === id);
      if (index < 0 || actions[index].state === 'on') return;
      return onSelect(index === 0 ? null : options[index - 1].id);
    };
    return () => { handler.current = null; };
  }, [actions, disabled, onSelect, options]);

  const accessibility = {
    accessible: true,
    accessibilityRole: 'button',
    accessibilityLabel: title,
    accessibilityValue: { text: subtitle },
    accessibilityState: { disabled },
  };
  if (MenuView) {
    // Keep the animated text outside the SwiftUI menu label. Its RNHostView
    // measures its own content, so give the clear tap target the row's bounds.
    const measure = ({ nativeEvent: { layout: { width, height } } }) => {
      setSize(prev => prev?.width === width && prev.height === height ? prev : { width, height });
    };
    return (
      <View style={StyleSheet.absoluteFill} onLayout={measure}>
        <MenuView
          testID="your-mix-style-menu"
          style={StyleSheet.absoluteFill}
          title={title}
          actions={actions}
          shouldOpenOnLongPress={false}
          onPressAction={({ nativeEvent }) => handler.current?.(nativeEvent.event)}
        >
          <View {...accessibility} collapsable={false} style={size} />
        </MenuView>
      </View>
    );
  }

  // Older binaries without Expo UI still get a native chooser.
  const open = () => ActionSheetIOS.showActionSheetWithOptions({
    title,
    options: [...actions.map(item => (item.state === 'on' ? '✓ ' : '') + item.title), translate('cancel')],
    cancelButtonIndex: actions.length,
    userInterfaceStyle: 'dark',
  }, index => {
    if (actions[index]) handler.current?.(actions[index].id);
  });
  return (
    <Pressable
      {...accessibility}
      testID="your-mix-style-menu"
      style={StyleSheet.absoluteFill}
      onPress={open}
      disabled={disabled}
    />
  );
}

import React, { useRef } from 'react';
import { Platform, StyleSheet, TouchableOpacity, View } from 'react-native';
import Constants from 'expo-constants';
import { MenuView } from '@react-native-menu/menu';
import CoverImage from '../media/CoverImage';
import { useTranslation } from '../localization/useLanguage';

export function hasNativePreviewMenu() {
  return (
    Platform.OS === 'ios' &&
    Constants.appOwnership !== 'expo' &&
    Constants.executionEnvironment !== 'storeClient'
  );
}

export default function EntityPreviewMenu({
  as: Row = TouchableOpacity,
  menuStyle,
  preview,
  previewArtwork,
  actions,
  onSelect,
  onOpenFallback,
  onMenuVisibilityChange,
  onPress,
  onPressIn,
  accessibilityActionLabel,
  accessibilityActionName = 'menu_actions',
  trackMenu = false,
  dragUrl,
  ...rowProps
}) {
  const translate = useTranslation();
  const menuWasShown = useRef(false);
  const accessibleRow = onOpenFallback && {
    accessibilityActions: [
      { name: accessibilityActionName, label: accessibilityActionLabel ?? translate('actions') },
    ],
    onAccessibilityAction: ({ nativeEvent }) => {
      if (nativeEvent.actionName === accessibilityActionName) onOpenFallback();
    },
  };
  if (!hasNativePreviewMenu()) {
    return (
      <Row
        {...rowProps}
        {...accessibleRow}
        onPress={onPress}
        onPressIn={onPressIn}
        onLongPress={onOpenFallback}
      />
    );
  }

  return (
    <MenuView
      actions={actions ?? [{ id: 'open', title: translate('open'), image: 'arrow.up.right' }]}
      style={menuStyle}
      themeVariant="dark"
      shouldOpenOnLongPress
      puukPreview={preview}
      puukTrackMenu={trackMenu}
      puukDragUrl={dragUrl}
      onTouchStartCapture={({ nativeEvent }) => {
        // Pressability can emit another press-in when the same finger slides back into the row.
        if (nativeEvent.touches.length === 1) menuWasShown.current = false;
      }}
      onOpenMenu={() => {
        menuWasShown.current = true;
        onMenuVisibilityChange?.(true);
      }}
      onCloseMenu={onMenuVisibilityChange && (() => onMenuVisibilityChange(false))}
      onPressAction={({ nativeEvent: { event } }) => {
        if (event === 'open') onPress?.();
        else onSelect?.(event);
      }}
    >
      <Row
        {...rowProps}
        {...accessibleRow}
        onPressIn={onPressIn}
        onPress={(event) => {
          // VoiceOver activation has no touch identifier or press-in event.
          if (!menuWasShown.current || event?.nativeEvent?.identifier == null) {
            onPress?.(event);
          }
        }}
      />
      {previewArtwork && (
        <View
          pointerEvents="none"
          importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden
          style={styles.artwork}
        >
          <CoverImage source={previewArtwork} style={styles.image} />
        </View>
      )}
    </MenuView>
  );
}

const styles = StyleSheet.create({
  // Keep artwork available to UIKit for rows that show text only.
  artwork: { position: 'absolute', top: 0, left: 0, opacity: 0 },
  image: { width: 76, height: 76 },
});

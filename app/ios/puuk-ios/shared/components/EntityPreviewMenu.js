import React, { useCallback, useMemo, useRef } from 'react';
import { ActionSheetIOS, Platform, StyleSheet, TouchableOpacity, View } from 'react-native';
import Constants from 'expo-constants';
import { MenuView } from '@react-native-menu/menu';
import CoverImage from '../media/CoverImage';
import { useTranslation } from '../localization/useLanguage';
import { formatShareUrl, presentShareEntity, SHARE_LINKS_ENABLED } from '../../utils/shareLinks';

export function hasNativePreviewMenu() {
  return (
    Platform.OS === 'ios' &&
    Constants.appOwnership !== 'expo' &&
    Constants.executionEnvironment !== 'storeClient'
  );
}

const EntityPreviewMenu = React.memo(function EntityPreviewMenu({
  as: Row = TouchableOpacity,
  menuStyle,
  preview,
  previewArtwork,
  actions,
  extraActions,
  onSelect,
  onOpenFallback: customFallback,
  onMenuVisibilityChange,
  onPress,
  onPressIn,
  accessibilityActionLabel,
  accessibilityActionName = 'menu_actions',
  accessibilityActions,
  onAccessibilityAction,
  openTitle,
  shareType,
  shareEntity,
  libraryKey,
  ...rowProps
}) {
  const translate = useTranslation();
  const menuWasShown = useRef(false);
  const dragUrl = useMemo(() => {
    if (!SHARE_LINKS_ENABLED || !shareType || !shareEntity) return undefined;
    try {
      return formatShareUrl(shareEntity, shareType);
    } catch {
      // Local and older catalog entries may have no canonical share ID.
      return undefined;
    }
  }, [shareType, shareEntity]);

  const menuActions = useMemo(() => {
    if (actions) return actions;
    const items = [{ id: 'open', title: openTitle ?? translate('open'), image: 'arrow.up.right' }];
    if (dragUrl) items.push({ id: 'share', title: translate('share'), image: 'square.and.arrow.up' });
    return extraActions ? items.concat(extraActions) : items;
  }, [actions, extraActions, openTitle, translate, dragUrl]);

  const handleTouchStartCapture = useCallback(({ nativeEvent }) => {
    // Pressability can emit another press-in when the same finger slides back into the row.
    if (nativeEvent.touches.length === 1) menuWasShown.current = false;
  }, []);

  const handleOpenMenu = useCallback(() => {
    menuWasShown.current = true;
    onMenuVisibilityChange?.(true);
  }, [onMenuVisibilityChange]);

  const handleCloseMenu = useMemo(
    () => (onMenuVisibilityChange ? () => onMenuVisibilityChange(false) : undefined),
    [onMenuVisibilityChange],
  );

  const selectAction = useCallback(
    (event) => {
      if (event === 'open') onPress?.();
      else if (!actions && event === 'share' && dragUrl) presentShareEntity(dragUrl);
      else onSelect?.(event);
    },
    [onPress, onSelect, actions, dragUrl],
  );

  const handlePressAction = useCallback(
    ({ nativeEvent: { event } }) => selectAction(event),
    [selectAction],
  );

  const showActions = useCallback(() => {
    const destructive = menuActions.findIndex(action => action.attributes?.destructive);
    ActionSheetIOS.showActionSheetWithOptions({
      title: preview?.title,
      options: [translate('cancel'), ...menuActions.map(action => action.title)],
      cancelButtonIndex: 0,
      destructiveButtonIndex: destructive < 0 ? undefined : destructive + 1,
    }, index => {
      const action = menuActions[index - 1];
      if (action) selectAction(action.id);
    });
  }, [menuActions, preview?.title, translate, selectAction]);
  const onOpenFallback = customFallback ?? (extraActions ? showActions : undefined);

  const accessibleRow = useMemo(
    () =>
      onOpenFallback
        ? {
            accessibilityActions: [
              {
                name: accessibilityActionName,
                label: accessibilityActionLabel ?? translate('actions'),
              },
              ...(accessibilityActions ?? []),
            ],
            onAccessibilityAction: (event) => {
              if (event.nativeEvent.actionName === accessibilityActionName) {
                onOpenFallback();
              } else onAccessibilityAction?.(event);
            },
          }
        : { accessibilityActions, onAccessibilityAction },
    [onOpenFallback, accessibilityActionName, accessibilityActionLabel, accessibilityActions, onAccessibilityAction, translate],
  );

  const handleRowPress = useCallback(
    (event) => {
      // VoiceOver activation has no touch identifier or press-in event.
      if (!menuWasShown.current || event?.nativeEvent?.identifier == null) {
        onPress?.(event);
      }
    },
    [onPress],
  );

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
      actions={menuActions}
      style={menuStyle}
      themeVariant="dark"
      shouldOpenOnLongPress
      puukPreview={preview}
      puukDragUrl={dragUrl}
      puukLibraryKey={libraryKey}
      onTouchStartCapture={handleTouchStartCapture}
      onOpenMenu={handleOpenMenu}
      onCloseMenu={handleCloseMenu}
      onPressAction={handlePressAction}
    >
      <Row
        {...rowProps}
        {...accessibleRow}
        onPressIn={onPressIn}
        onPress={handleRowPress}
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
});

export default EntityPreviewMenu;

const styles = StyleSheet.create({
  // Keep artwork available to UIKit for rows that show text only.
  artwork: { position: 'absolute', top: 0, left: 0, opacity: 0 },
  image: { width: 76, height: 76 },
});

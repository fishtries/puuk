import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, FlatList, StyleSheet, Text, TouchableOpacity, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { ReduceMotion, runOnJS, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { getTrackId } from '../domain/trackAdapter';
import { musicLabel } from '../localization/musicLabel';
import { useTranslation } from '../localization/useLanguage';

export function TrackOrderButton({ onPress }) {
  const translate = useTranslation();
  return (
    <TouchableOpacity style={styles.orderButton} accessibilityRole="button"
      accessibilityLabel={translate('trackOrder')} onPress={onPress}>
      <Ionicons name="list" size={18} color="#FFDAB9" />
      <Text style={styles.orderLabel}>{translate('trackOrder')}</Text>
      <Ionicons name="chevron-forward" size={16} color="#8e8e93" />
    </TouchableOpacity>
  );
}

const trackId = (track) => String(getTrackId(track));
const LIST_INSET = 12;
const HANDLE_WIDTH = 44;
const EDGE_ZONE = 56;
const BOTTOM_INSET = 120;
const spring = { damping: 24, stiffness: 260, reduceMotion: ReduceMotion.System };

const OrderRow = React.memo(function OrderRow({ item, index, rowHeight, shift = 0, hidden, lifted, disabled, canMoveUp, canMoveDown, onMove }) {
  const translate = useTranslation();
  const title = musicLabel(item.title, translate);
  const position = useAnimatedStyle(() => ({ transform: [{ translateY: withSpring(shift, spring) }] }));
  const accessibilityActions = [
    ...(canMoveUp ? [{ name: 'moveUp', label: translate('moveUp') }] : []),
    ...(canMoveDown ? [{ name: 'moveDown', label: translate('moveDown') }] : []),
  ];
  return (
    <Animated.View style={[styles.row, { height: rowHeight }, position, lifted && styles.lifted, hidden && styles.hidden]}
      accessibilityElementsHidden={hidden}>
      <Text style={styles.number}>{index + Math.sign(shift) + 1}</Text>
      <Text style={styles.trackTitle} numberOfLines={1}>{title}</Text>
      <View style={styles.handle} accessible={!lifted} accessibilityRole="adjustable"
        accessibilityLabel={title} accessibilityHint={translate('dragTrackOrder')}
        accessibilityState={{ disabled }}
        accessibilityActions={disabled ? [] : accessibilityActions}
        onAccessibilityAction={({ nativeEvent }) => {
          if (disabled) return;
          if (nativeEvent.actionName === 'moveUp' && canMoveUp) onMove(index, index - 1);
          if (nativeEvent.actionName === 'moveDown' && canMoveDown) onMove(index, index + 1);
        }}>
        <Ionicons name="reorder-three-outline" size={25} color={disabled ? '#555' : '#aaa'} />
      </View>
    </Animated.View>
  );
});

export default function TrackOrderEditor({ tracks, identify = trackId, saveOrder, onCancel, onSaved, onConflict }) {
  const translate = useTranslation();
  const [original] = useState(tracks);
  const [draft, setDraft] = useState(original);
  const [saving, setSaving] = useState(false);
  const pendingRequest = useRef(null);
  const list = useRef(null);
  const scroll = useRef(0);
  const viewportHeight = useRef(0);
  const activeDrag = useRef(null);
  const [preview, setPreview] = useState(null);
  const sourceTop = useSharedValue(0);
  const translation = useSharedValue(0);
  const gestureStart = useSharedValue(0);
  const viewport = useSharedValue({ width: 0, height: 0 });
  const lastRow = useSharedValue(null);
  const scrolled = useSharedValue(0);
  const { fontScale } = useWindowDimensions();
  const rowHeight = Math.max(52, Math.ceil(27 * fontScale + 16));
  useEffect(() => () => pendingRequest.current?.abort(), []);
  const changed = useMemo(
    () => draft.some((track, index) => track !== original[index]),
    [draft, original],
  );
  const move = useCallback((from, to) => {
    if (pendingRequest.current || from === to) return;
    setDraft((current) => {
      if (from < 0 || from >= current.length || to < 0 || to >= current.length) return current;
      const next = [...current];
      const [track] = next.splice(from, 1);
      next.splice(to, 0, track);
      return next;
    });
  }, []);

  const beginDrag = useCallback((y) => {
    if (pendingRequest.current || activeDrag.current) return;
    const from = Math.floor((y + scroll.current) / rowHeight);
    if (from < 0 || from >= draft.length) return;
    sourceTop.value = from * rowHeight - scroll.current;
    list.current?.scrollToOffset({ offset: scroll.current, animated: false });
    activeDrag.current = { from, to: from, startScroll: scroll.current, translation: 0 };
    setPreview({ from, to: from });
  }, [draft.length, rowHeight, sourceTop]);

  const updateDrag = useCallback((offset, autoScroll = false) => {
    const drag = activeDrag.current;
    if (!drag) return;
    drag.translation = offset;
    const top = drag.from * rowHeight - drag.startScroll + offset;
    if (autoScroll) {
      const max = Math.max(0, draft.length * rowHeight + BOTTOM_INSET - viewportHeight.current);
      const center = top + rowHeight / 2;
      const delta = center < EDGE_ZONE ? -12 : center > viewportHeight.current - EDGE_ZONE ? 12 : 0;
      const next = Math.max(0, Math.min(max, scroll.current + delta));
      if (next !== scroll.current) {
        scroll.current = next;
        scrolled.value = next - drag.startScroll;
        list.current?.scrollToOffset({ offset: next, animated: false });
      }
    }
    const to = Math.max(0, Math.min(draft.length - 1, Math.round((top + scroll.current) / rowHeight)));
    if (to !== drag.to) {
      drag.to = to;
      setPreview({ from: drag.from, to });
    }
  }, [draft.length, rowHeight, scrolled]);

  const finishDrag = useCallback((commit, offset) => {
    const drag = activeDrag.current;
    if (!drag) return;
    if (commit) {
      updateDrag(offset);
      move(drag.from, drag.to);
    }
    activeDrag.current = null;
    setPreview(null);
  }, [move, updateDrag]);

  const dragging = preview !== null;
  useEffect(() => {
    if (!dragging) return;
    const timer = setInterval(() => {
      if (activeDrag.current) updateDrag(activeDrag.current.translation, true);
    }, 28);
    return () => clearInterval(timer);
  }, [dragging, updateDrag]);

  const scrollGesture = useMemo(() => Gesture.Native(), []);
  const dragGesture = useMemo(() => Gesture.Pan()
    .enabled(!saving && draft.length > 1)
    .maxPointers(1)
    .activeOffsetY([-3, 3])
    .failOffsetX([-14, 14])
    .blocksExternalGesture(scrollGesture)
    .onTouchesDown((event, manager) => {
      const touch = event.changedTouches[0];
      if (!touch || touch.x < viewport.value.width - HANDLE_WIDTH - LIST_INSET) {
        manager.fail();
        return;
      }
      gestureStart.value = touch.y;
    })
    .onStart(() => {
      translation.value = 0;
      scrolled.value = 0;
      lastRow.value = null;
      runOnJS(beginDrag)(gestureStart.value);
    })
    .onUpdate((event) => {
      translation.value = event.translationY;
      // Send precise coordinates at the edges for the existing auto-scroll timer.
      // In the interior only the row under the finger affects the preview.
      const center = sourceTop.value + event.translationY + rowHeight / 2;
      if (center >= EDGE_ZONE && center <= viewport.value.height - EDGE_ZONE) {
        const row = Math.round((event.translationY + scrolled.value) / rowHeight);
        if (row === lastRow.value) return;
        lastRow.value = row;
      } else {
        lastRow.value = null;
      }
      runOnJS(updateDrag)(event.translationY);
    })
    .onFinalize((event, success) => {
      runOnJS(finishDrag)(success, event.translationY);
    }),
  [saving, draft.length, scrollGesture, viewport, gestureStart, translation, sourceTop, rowHeight,
    scrolled, lastRow, beginDrag, updateDrag, finishDrag]);
  const floatingPosition = useAnimatedStyle(() => ({
    transform: [{ translateY: sourceTop.value + translation.value }],
  }));
  const getItemLayout = useCallback((_, index) => ({
    length: rowHeight, offset: rowHeight * index, index,
  }), [rowHeight]);
  const save = async () => {
    if (!changed || pendingRequest.current || activeDrag.current) return;
    const request = new AbortController();
    pendingRequest.current = request;
    setSaving(true);
    try {
      const result = await saveOrder(draft, original, request.signal);
      if (request.signal.aborted) return;
      if (result === null) {
        Alert.alert(translate('trackOrderChanged'));
        onConflict();
        return;
      }
      onSaved(result);
    } catch {
      if (!request.signal.aborted) Alert.alert(translate('trackOrderSaveFailed'));
    } finally {
      pendingRequest.current = null;
      if (!request.signal.aborted) setSaving(false);
    }
  };

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.textButton} accessibilityRole="button" disabled={saving} onPress={onCancel}>
          <Text style={styles.label}>{translate('cancel')}</Text>
        </TouchableOpacity>
        <Text style={styles.title} accessibilityRole="header">{translate('trackOrder')}</Text>
        <TouchableOpacity style={styles.textButton} accessibilityRole="button" disabled={!changed || saving || dragging} onPress={save}>
          <Text style={[styles.save, (!changed || saving || dragging) && styles.disabled]}>{translate(saving ? 'trackOrderSaving' : 'save')}</Text>
        </TouchableOpacity>
      </View>
      <GestureDetector gesture={dragGesture}>
        <View style={styles.viewport} collapsable={false} onLayout={({ nativeEvent: { layout } }) => {
          viewport.value = { width: layout.width, height: layout.height };
          viewportHeight.current = layout.height;
        }}>
          <GestureDetector gesture={scrollGesture}>
            <FlatList
              ref={list}
              data={draft}
              extraData={preview}
              keyExtractor={identify}
              getItemLayout={getItemLayout}
              scrollEnabled={!dragging}
              scrollEventThrottle={16}
              onScroll={({ nativeEvent }) => {
                if (!activeDrag.current) scroll.current = nativeEvent.contentOffset.y;
              }}
              contentContainerStyle={styles.list}
              renderItem={({ item, index }) => {
                const { from, to } = preview ?? {};
                let shift = 0;
                if (from < to && index > from && index <= to) shift = -rowHeight;
                if (from > to && index >= to && index < from) shift = rowHeight;
                return (
                  <OrderRow item={item} index={index} rowHeight={rowHeight} shift={shift}
                    hidden={from === index} disabled={saving || dragging} onMove={move}
                    canMoveUp={index > 0} canMoveDown={index < draft.length - 1} />
                );
              }}
            />
          </GestureDetector>
          {preview && (
            <Animated.View style={[styles.floating, floatingPosition]} pointerEvents="none"
              accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <OrderRow item={draft[preview.from]} index={preview.to} rowHeight={rowHeight} lifted />
            </Animated.View>
          )}
        </View>
      </GestureDetector>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  header: {
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#333',
  },
  title: { flex: 1, color: '#fff', fontSize: 17, fontWeight: '700', textAlign: 'center' },
  textButton: { minHeight: 44, justifyContent: 'center' },
  orderButton: {
    flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 46,
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, backgroundColor: '#141414',
  },
  orderLabel: { flex: 1, color: '#fff', fontSize: 15, fontWeight: '600' },
  label: { color: '#fff', fontSize: 15 },
  save: { color: '#FFDAB9', fontSize: 15, fontWeight: '600' },
  disabled: { opacity: 0.45 },
  viewport: { flex: 1, overflow: 'hidden' },
  list: { paddingHorizontal: LIST_INSET, paddingBottom: BOTTOM_INSET },
  floating: { position: 'absolute', top: 0, left: LIST_INSET, right: LIST_INSET, zIndex: 1 },
  row: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: '#000',
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#252525',
  },
  number: { minWidth: 32, color: '#aaa', fontSize: 14, fontVariant: ['tabular-nums'] },
  trackTitle: { flex: 1, color: '#fff', fontSize: 16, paddingVertical: 6 },
  handle: { width: HANDLE_WIDTH, height: 44, alignItems: 'center', justifyContent: 'center' },
  hidden: { opacity: 0 },
  lifted: { backgroundColor: '#27272a', borderRadius: 8 },
});

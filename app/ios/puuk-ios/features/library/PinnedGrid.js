import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ActionSheetIOS, Pressable, StyleSheet, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';
import { musicLabel } from '../../shared/localization/musicLabel';
import { useTranslation } from '../../shared/localization/useLanguage';
import { getSettings } from '../../shared/storage/settings';
import { libraryColors } from './libraryTheme';

const spring = {
  damping: 24,
  stiffness: 260,
  reduceMotion: ReduceMotion.System,
};

// Use measured row boundaries: large text can make individual rows taller.
function destination(slots, from, dx, dy) {
  const origin = slots[from];
  const x = origin.x + origin.width / 2 + dx;
  const y = origin.y + origin.height / 2 + dy;
  let row = 0;
  while (
    row + 2 < slots.length &&
    y > (slots[row].y + slots[row].height + slots[row + 2].y) / 2
  ) {
    row += 2;
  }
  return row + 1 < slots.length && x >= slots[row + 1].x ? row + 1 : row;
}

function PinCell({
  item,
  index,
  count,
  gap,
  children,
  scrollGesture,
  scrollDelta,
  preview,
  onLayout,
  onStart,
  onUpdate,
  onFinish,
  onStep,
}) {
  const translate = useTranslation();
  const key = item.key;
  const dx = useSharedValue(0);
  const dy = useSharedValue(0);
  const dragging = preview?.from === index;
  let target = index;
  if (preview) {
    const { from, to } = preview;
    if (from < index && index <= to) target--;
    if (from > index && index >= to) target++;
  }
  const shiftX = preview ? preview.slots[target].x - preview.slots[index].x : 0;
  const shiftY = preview ? preview.slots[target].y - preview.slots[index].y : 0;
  const moving = !!preview;
  const position = useAnimatedStyle(() => ({
    transform: [
      {
        translateX: dragging
          ? dx.value
          : moving
            ? withSpring(shiftX, spring)
            : 0,
      },
      {
        translateY: dragging
          ? dy.value + scrollDelta.value
          : moving
            ? withSpring(shiftY, spring)
            : 0,
      },
    ],
  }));
  const drag = useMemo(
    () =>
      Gesture.Pan()
        .maxPointers(1)
        .minDistance(4)
        .blocksExternalGesture(scrollGesture)
        .onStart(() => {
          dx.value = 0;
          dy.value = 0;
          runOnJS(onStart)(key);
        })
        .onUpdate(({ translationX, translationY }) => {
          dx.value = translationX;
          dy.value = translationY;
          runOnJS(onUpdate)(key, translationX, translationY);
        })
        .onFinalize(({ translationX, translationY }, success) => {
          runOnJS(onFinish)(key, success, translationX, translationY);
        }),
    [dx, dy, key, onStart, onUpdate, onFinish, scrollGesture],
  );

  const title =
    item.type === 'playlist' ? item.title : musicLabel(item.title, translate);
  const steps = [
    ...(index > 0
      ? [{ name: 'decrement', label: translate('pinEarlier'), offset: -1 }]
      : []),
    ...(index + 1 < count
      ? [{ name: 'increment', label: translate('pinLater'), offset: 1 }]
      : []),
  ];
  const showMoves = () => {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title,
        options: [...steps.map((step) => step.label), translate('cancel')],
        cancelButtonIndex: steps.length,
      },
      (selected) => {
        if (steps[selected]) onStep(key, steps[selected].offset);
      },
    );
  };

  return (
    <Animated.View
      testID={`pin-cell-${key}`}
      style={[
        styles.cell,
        { paddingHorizontal: gap / 2 },
        dragging && styles.dragging,
        position,
      ]}
      onLayout={({ nativeEvent }) => onLayout(index, nativeEvent.layout)}
    >
      {children}
      {count > 1 && (
        <GestureDetector gesture={drag}>
          <Pressable
            collapsable={false}
            style={[styles.handle, { right: gap / 2 }]}
            testID={`pin-handle-${key}`}
            accessibilityRole="adjustable"
            accessibilityLabel={translate('pinPosition', { title })}
            accessibilityHint={translate('reorderOrOpenMenu')}
            accessibilityValue={{ min: 1, now: index + 1, max: count }}
            accessibilityActions={steps.map(({ name, label }) => ({
              name,
              label,
            }))}
            onAccessibilityAction={({ nativeEvent }) => {
              const step = steps.find(
                (action) => action.name === nativeEvent.actionName,
              );
              if (step) onStep(key, step.offset);
            }}
            onPress={showMoves}
          >
            <Ionicons
              name="reorder-three-outline"
              size={21}
              color={libraryColors.secondaryText}
            />
          </Pressable>
        </GestureDetector>
      )}
    </Animated.View>
  );
}

export default function PinnedGrid({
  items,
  active,
  renderCollection,
  onMove,
  gap,
  listRef,
  viewport,
  scrollGesture,
}) {
  const layouts = useRef([]);
  const drag = useRef(null);
  const scrollDelta = useSharedValue(0);
  const [pendingPreview, setPreview] = useState(null);
  const keys = items.map((item) => item.key);
  const signature = JSON.stringify(keys);
  const preview =
    active && pendingPreview?.signature === signature ? pendingPreview : null;
  const cards = useMemo(
    () => items.map((item) => renderCollection(item, true, items.length > 1)),
    [items, renderCollection],
  );
  const gridHeight = useRef(0);

  // A reload, tab switch or unmount must never commit a stale drag.
  useLayoutEffect(() => {
    setPreview(null);
    return () => {
      drag.current = null;
    };
  }, [signature, active]);

  const start = useCallback(
    (key) => {
      const from = items.findIndex((item) => item.key === key);
      const slots = layouts.current.slice(0, items.length);
      if (
        !active ||
        drag.current ||
        from < 0 ||
        items.some((_, i) => !slots[i])
      )
        return;
      scrollDelta.value = 0;
      const scroll = viewport.current.offset;
      drag.current = {
        key,
        from,
        to: from,
        slots,
        scroll,
        startScroll: scroll,
        dx: 0,
        dy: 0,
      };
      setPreview({ from, to: from, slots, signature });
      if (getSettings().hapticsEnabled ?? true) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
    },
    [active, items, signature, viewport, scrollDelta],
  );

  const update = useCallback((key, dx, dy) => {
    const current = drag.current;
    if (!current || current.key !== key) return;
    current.dx = dx;
    current.dy = dy;
    const { from, slots, scroll, startScroll } = current;
    const to = destination(slots, from, dx, dy + scroll - startScroll);
    if (current.to === to) return;
    current.to = to;
    setPreview((previous) => previous && { ...previous, to });
  }, []);

  const finish = useCallback(
    (key, success, dx, dy) => {
      const current = drag.current;
      if (!current || current.key !== key) return;
      if (success) update(key, dx, dy);
      drag.current = null;
      setPreview(null);
      if (success && current.from !== current.to)
        onMove(key, items[current.to].key);
    },
    [update, onMove, items],
  );

  const dragging = !!preview;
  useEffect(() => {
    if (!dragging) return;
    const timer = setInterval(() => {
      const current = drag.current;
      const height = viewport.current.height - viewport.current.bottomInset;
      if (!current || height <= 0) return;
      const { key, slots, from, dx, dy, scroll, startScroll } = current;
      const center = slots[from].y + slots[from].height / 2 + dy - startScroll;
      const step = center < 44 ? -10 : center > height - 44 ? 10 : 0;
      if (!step) return;
      const max = Math.max(0, gridHeight.current + 16 - height);
      if (step > 0 && scroll >= max) return;
      const next =
        step < 0 ? Math.max(0, scroll + step) : Math.min(max, scroll + step);
      if (next === scroll) return;
      current.scroll = next;
      scrollDelta.value = next - startScroll;
      listRef.current?.scrollToOffset({ offset: next, animated: false });
      update(key, dx, dy);
    }, 28);
    return () => clearInterval(timer);
  }, [dragging, viewport, scrollDelta, listRef, update]);

  const step = (key, offset) => {
    const index = keys.indexOf(key);
    if (!drag.current && index >= 0 && keys[index + offset])
      onMove(key, keys[index + offset]);
  };

  return (
    <View
      testID="library-featured"
      style={[styles.grid, { marginHorizontal: -gap / 2, rowGap: gap }]}
      onLayout={({ nativeEvent }) => {
        gridHeight.current = nativeEvent.layout.height;
      }}
    >
      {items.map((item, index) => (
        <PinCell
          key={item.key}
          item={item}
          index={index}
          count={items.length}
          gap={gap}
          scrollGesture={scrollGesture}
          scrollDelta={scrollDelta}
          preview={preview}
          onLayout={(slot, layout) => {
            layouts.current[slot] = layout;
          }}
          onStart={start}
          onUpdate={update}
          onFinish={finish}
          onStep={step}
        >
          {cards[index]}
        </PinCell>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 18 },
  cell: { width: '50%' },
  dragging: { zIndex: 1, opacity: 0.92 },
  handle: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 44,
    justifyContent: 'center',
    alignItems: 'flex-end',
    paddingRight: 5,
  },
});

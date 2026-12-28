import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import { MenuView } from '@react-native-menu/menu';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';
import { SymbolView } from 'expo-symbols';
import { hasNativePreviewMenu } from '../../shared/components/EntityPreviewMenu';
import { useTranslation } from '../../shared/localization/useLanguage';
import { getSettings } from '../../shared/storage/settings';
import { libraryColors, useLibraryAccent } from './libraryTheme';

const spring = {
  damping: 24,
  stiffness: 260,
  reduceMotion: ReduceMotion.System,
};
const topInset = 8;
export const pinnedCardHeight = 72;
export const gridGap = 12;
const gridMargin = 18;
const edgeZone = 48;
const savedTarget = 'saved';
const noActions = [];

// Dynamic Type can change the height of each row. For a new pin reserve
// one extra slot, including when all the previous cards were unpinned.
function nextSlot(slots, width) {
  const last = slots.at(-1);
  if (!last) return { x: 0, y: 0, width, height: pinnedCardHeight };
  if (slots.length % 2) return { ...last, x: last.width };
  return {
    x: 0,
    y: last.y + last.height + gridGap,
    width: last.width,
    height: pinnedCardHeight,
  };
}

function rowEnd(slots, index) {
  'worklet';
  const here = slots[index];
  const next = slots[index + 2];
  return next
    ? (here.y + here.height + next.y) / 2
    : here.y + here.height + gridGap;
}

function destination(slots, x, y, adding) {
  'worklet';
  const last = slots.at(-1);
  if (y < -44) return null;
  if (y > last.y + last.height + gridGap) return adding ? null : savedTarget;
  let row = 0;
  while (row + 2 < slots.length && y > rowEnd(slots, row)) {
    row += 2;
  }
  return row + 1 < slots.length && x >= slots[row + 1].x ? row + 1 : row;
}

// Expo Go has no native row menu or drop interaction.
function useFallbackPan(
  active,
  scrollGesture,
  source,
  finger,
  dragArea,
  dragScroll,
  start,
  update,
  finish,
) {
  const touch = useSharedValue(null);
  const lastSlot = useSharedValue(undefined);
  return useMemo(
    () =>
      Gesture.Pan()
        .enabled(active)
        .maxPointers(1)
        .manualActivation(true)
        .blocksExternalGesture(scrollGesture)
        .onTouchesDown((event, manager) => {
          const first = event.changedTouches[0];
          if (event.numberOfTouches !== 1 || !first) {
            manager.fail();
            return;
          }
          touch.value = { x: first.x, y: first.y, time: Date.now() };
        })
        .onTouchesMove((event, manager) => {
          const initial = touch.value;
          const point = event.changedTouches[0];
          if (!initial || !point) return;
          if (Math.hypot(point.x - initial.x, point.y - initial.y) < 6) return;
          if (!source.value || Date.now() - initial.time < 160) {
            manager.fail();
            return;
          }
          manager.activate();
        })
        .onStart(({ x, y }) => {
          const initial = touch.value;
          touch.value = null;
          if (!initial || !source.value) return;
          finger.value = { x, y };
          lastSlot.value = undefined;
          runOnJS(start)(source.value, initial.x, initial.y);
        })
        .onUpdate(({ x, y }) => {
          finger.value = { x, y };
          const area = dragArea.value;
          // Outside the scroll zones only a new drop slot needs a JS preview.
          if (
            area &&
            x >= 0 &&
            x < area.width &&
            y >= edgeZone &&
            y <= area.height - edgeZone
          ) {
            const slot = destination(
              area.slots,
              x - area.left,
              y + dragScroll.value - topInset,
              area.adding,
            );
            if (slot === lastSlot.value) return;
            lastSlot.value = slot;
          } else {
            lastSlot.value = undefined;
          }
          runOnJS(update)(x, y);
        })
        .onFinalize(({ x, y }, success) => {
          touch.value = null;
          source.value = null;
          runOnJS(finish)(success, x, y);
        }),
    [
      active,
      scrollGesture,
      source,
      finger,
      dragArea,
      dragScroll,
      lastSlot,
      touch,
      start,
      update,
      finish,
    ],
  );
}

function PinCell({ item, index, children, preview, onLayout, source }) {
  const dragging = preview?.from === index;
  let target = index;
  if (preview?.to != null) {
    const { from } = preview;
    const to = preview.to === savedTarget ? preview.slots.length : preview.to;
    if (from < index && index <= to) target--;
    if (from > index && index >= to) target++;
  }
  const shiftX = preview ? preview.slots[target].x - preview.slots[index].x : 0;
  const shiftY = preview ? preview.slots[target].y - preview.slots[index].y : 0;
  const moving = !!preview;
  const position = useAnimatedStyle(() => ({
    transform: [
      { translateX: moving ? withSpring(shiftX, spring) : 0 },
      { translateY: moving ? withSpring(shiftY, spring) : 0 },
    ],
  }));
  return (
    <Animated.View
      testID={`pin-cell-${item.key}`}
      style={[styles.cell, dragging && styles.hidden, position]}
      onLayout={({ nativeEvent }) => onLayout(index, nativeEvent.layout)}
      onTouchStartCapture={
        source
          ? () => {
              source.value = item.key;
            }
          : undefined
      }
    >
      {children}
    </Animated.View>
  );
}

// Multi-column FlatList creates a new array for each pair on header updates.
// Search uses the same cards with no drag source.
export const GridCell = React.memo(function GridCell({
  item,
  renderCollection,
  source,
  inLibrary,
  dragging,
}) {
  return (
    <View
      testID={inLibrary ? `saved-cell-${item.key}` : undefined}
      style={[styles.cell, styles.saved, dragging && styles.dimmed]}
      onTouchStartCapture={
        source
          ? () => {
              source.value = item.key;
            }
          : undefined
      }
    >
      {renderCollection(item, { libraryKey: inLibrary ? item.key : undefined })}
    </View>
  );
});

function DropSlot({ preview }) {
  const translate = useTranslation();
  const accent = useLibraryAccent();
  const { slots, to, from } = preview;
  const slot = slots[to ?? from];
  return (
    <View
      pointerEvents="none"
      style={{
        width: slots.length === 1 ? '100%' : '50%',
        height: slots[from].height,
      }}
    >
      <View
        testID="pin-drop-target"
        style={[
          styles.drop,
          {
            borderColor: to == null ? libraryColors.secondaryText : accent,
            width: slot.width - gridGap,
            height: slot.height,
            left: slot.x - slots[from].x + gridGap / 2,
            top: slot.y - slots[from].y,
          },
        ]}
      >
        <SymbolView name="pin.fill" size={16} tintColor={accent} />
        <Text style={styles.dropLabel}>{translate('pin')}</Text>
      </View>
    </View>
  );
}

function UnpinTarget({ selected }) {
  const translate = useTranslation();
  const accent = useLibraryAccent();
  const color = selected ? accent : libraryColors.secondaryText;
  return (
    <View
      testID="unpin-drop-target"
      pointerEvents="none"
      style={[
        styles.drop,
        StyleSheet.absoluteFill,
        {
          borderColor: color,
          backgroundColor: selected
            ? libraryColors.surface
            : libraryColors.background,
        },
      ]}
    >
      <SymbolView name="pin.slash" size={16} tintColor={color} />
      <Text style={[styles.dropLabel, { color }]}>{translate('unpin')}</Text>
    </View>
  );
}

function FloatingCard({ preview, finger, renderCollection }) {
  const { offsetX, offsetY, width, item } = preview;
  const position = useAnimatedStyle(() => ({
    transform: [
      { translateX: finger.value.x - offsetX },
      { translateY: finger.value.y - offsetY },
    ],
  }));
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.floating, { width }, position]}
    >
      {renderCollection(item, { floating: true })}
    </Animated.View>
  );
}

// Listen on the viewport, since scrolling back to the pins can unmount
// the cell that supplied the original UIDragItem.
export default function LibraryGrid({
  data,
  featured,
  active,
  renderCollection,
  onMove,
  onPin,
  onUnpin,
  inset,
  listRef,
  bottomInset,
  savedTitle,
  savedFilters,
  ...listProps
}) {
  const layouts = useRef([]);
  const viewport = useRef({
    offset: 0,
    height: 0,
    width: 0,
    savedHeaderHeight: 0,
  });
  const drag = useRef(null);
  const native = hasNativePreviewMenu();
  const source = useSharedValue(null);
  const finger = useSharedValue({ x: 0, y: 0 });
  const dragArea = useSharedValue(null);
  const dragScroll = useSharedValue(0);
  const scrollGesture = useMemo(() => Gesture.Native(), []);
  const [pendingPreview, setPreview] = useState(null);
  const signature = JSON.stringify(featured.map((item) => item.key));
  const preview =
    active && pendingPreview?.signature === signature ? pendingPreview : null;
  const adding = preview?.from === featured.length;
  const canUnpin = !!preview && !adding;
  const cards = useMemo(
    () =>
      featured.map((item, pinIndex) =>
        renderCollection(item, {
          pinIndex,
          libraryKey: item.key,
        }),
      ),
    [featured, renderCollection],
  );
  const left = inset - gridGap / 2;
  const updateDragArea = useCallback(() => {
    const current = drag.current;
    if (native) return;
    dragArea.value = current
      ? {
          slots: current.slots,
          adding: current.adding,
          left,
          width: viewport.current.width,
          height: viewport.current.height - bottomInset,
        }
      : null;
  }, [bottomInset, left, dragArea, native]);
  useLayoutEffect(updateDragArea, [updateDragArea, preview?.slots]);

  useLayoutEffect(() => {
    setPreview(null);
    return () => {
      drag.current = null;
    };
  }, [signature, active]);

  useLayoutEffect(() => {
    const current = drag.current;
    if (
      current?.adding &&
      !data.some((item) => item.key === current.item.key)
    ) {
      drag.current = null;
      setPreview(null);
    }
  }, [data]);

  const start = useCallback(
    (key, x, y) => {
      const from = featured.findIndex((item) => item.key === key);
      const adding = from < 0;
      const item = adding
        ? data.find((item) => item.key === key)
        : featured[from];
      if (!active || !item || drag.current) return;
      const slots = layouts.current.slice(0, featured.length);
      if (featured.some((_, i) => !slots[i])) return;
      const { offset, width } = viewport.current;
      if (adding) slots.push(nextSlot(slots, width - 2 * left));
      const cardWidth = (width - 2 * left) / 2 - gridGap;
      const initial = {
        item,
        slots,
        signature,
        from: adding ? featured.length : from,
        to: adding ? null : from,
        width: cardWidth,
        offsetX: adding ? cardWidth / 2 : x - inset - slots[from].x,
        offsetY: adding
          ? pinnedCardHeight / 2
          : y + offset - topInset - slots[from].y,
      };
      drag.current = { ...initial, adding, scroll: offset, x, y };
      if (!native) dragScroll.value = offset;
      setPreview(initial);
      if (!native && (getSettings().hapticsEnabled ?? true)) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
    },
    [active, data, featured, signature, inset, left, dragScroll, native],
  );

  const update = useCallback(
    (x, y) => {
      const current = drag.current;
      if (!current) return;
      current.x = x;
      current.y = y;
      const { width, height } = viewport.current;
      const inside = x >= 0 && x < width && y >= 0 && y < height - bottomInset;
      const to = inside
        ? destination(
            current.slots,
            x - left,
            y + current.scroll - topInset,
            current.adding,
          )
        : null;
      if (current.to === to) return;
      current.to = to;
      setPreview((previous) => previous && { ...previous, to });
    },
    [left, bottomInset],
  );

  const finish = useCallback(
    (success, x, y) => {
      const current = drag.current;
      if (!current) return;
      if (success) update(x, y);
      drag.current = null;
      setPreview(null);
      const { from, to, item, adding } = current;
      if (!success || to == null || (to === from && !adding)) return;
      if (to === savedTarget) onUnpin(item.key);
      else if (adding) onPin(item.key, featured[to]?.key ?? null);
      else onMove(item.key, featured[to].key);
    },
    [update, onMove, onPin, onUnpin, featured],
  );

  const handleLibraryDrag = useCallback(
    ({ nativeEvent: { phase, itemKey, x, y } }) => {
      if (phase === 'begin') {
        start(itemKey, x, y);
      }
      if (drag.current?.item.key !== itemKey) return;
      if (phase === 'begin' || phase === 'move') update(x, y);
      else if (phase === 'drop' || phase === 'cancel')
        finish(phase === 'drop', x, y);
    },
    [start, update, finish],
  );
  const rowEnds = useMemo(() => {
    const slots = preview?.slots;
    if (!slots) return [];
    const ends = [];
    for (let i = 0; i < slots.length; i += 2) {
      ends.push(topInset + rowEnd(slots, i));
    }
    return ends;
  }, [preview?.slots]);
  const pan = useFallbackPan(
    active && !native,
    scrollGesture,
    source,
    finger,
    dragArea,
    dragScroll,
    start,
    update,
    finish,
  );
  const dragging = !!preview;
  useEffect(() => {
    if (!dragging) return;
    const timer = setInterval(() => {
      const current = drag.current;
      const height = viewport.current.height - bottomInset;
      if (!current || height <= 0) return;
      const { slots, x, y, scroll } = current;
      const last = slots.at(-1);
      // Allow the Saved target to scroll into reach below a tall pinned grid.
      const extra = current.adding
        ? 0
        : viewport.current.savedHeaderHeight + gridMargin;
      const max = Math.max(
        0,
        last.y + last.height + topInset * 2 + extra - height,
      );
      const step =
        y < edgeZone
          ? -Math.max(10, (scroll - max) / 12)
          : y > height - edgeZone
            ? 10
            : 0;
      if (!step || (step > 0 && scroll >= max)) return;
      const next =
        step < 0 ? Math.max(0, scroll + step) : Math.min(max, scroll + step);
      if (next === scroll) return;
      current.scroll = next;
      if (!native) dragScroll.value = next;
      listRef.current?.scrollToOffset({ offset: next, animated: false });
      update(x, y);
    }, 28);
    return () => clearInterval(timer);
  }, [dragging, bottomInset, listRef, update, dragScroll, native]);

  const renderItem = useCallback(
    ({ item }) => (
      <GridCell
        item={item}
        inLibrary
        renderCollection={renderCollection}
        source={native ? null : source}
        dragging={preview?.item.key === item.key}
      />
    ),
    [renderCollection, source, native, preview?.item.key],
  );

  const viewProps = {
    testID: 'library-viewport',
    style: styles.viewport,
    onLayout: ({ nativeEvent: { layout } }) => {
      viewport.current.height = layout.height;
      viewport.current.width = layout.width;
      if (drag.current) updateDragArea();
    },
  };
  const list = (
    <FlatList
      {...listProps}
      ref={listRef}
      onScroll={({ nativeEvent }) => {
        viewport.current.offset = nativeEvent.contentOffset.y;
      }}
      scrollEventThrottle={16}
      scrollEnabled={!dragging}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{
        paddingHorizontal: inset,
        paddingBottom: bottomInset + 16,
        paddingTop: topInset,
      }}
      data={data}
      numColumns={2}
      renderItem={renderItem}
      ListHeaderComponent={
        <>
          {(featured.length > 0 || adding) && (
            <View testID="library-featured" style={styles.grid}>
              {featured.map((item, i) => (
                <PinCell
                  key={item.key}
                  item={item}
                  index={i}
                  source={native ? null : source}
                  preview={preview}
                  onLayout={(slot, layout) => {
                    layouts.current[slot] = layout;
                  }}
                >
                  {cards[i]}
                </PinCell>
              ))}
              {adding && <DropSlot preview={preview} />}
            </View>
          )}
          <View
            onLayout={({ nativeEvent }) => {
              viewport.current.savedHeaderHeight = nativeEvent.layout.height;
            }}
          >
            {savedTitle}
            <View style={styles.savedFilters}>
              <View style={canUnpin && styles.hidden}>{savedFilters}</View>
              {canUnpin && (
                <UnpinTarget selected={preview.to === savedTarget} />
              )}
            </View>
          </View>
        </>
      }
    />
  );
  if (native) {
    return (
      <MenuView
        {...viewProps}
        actions={noActions}
        puukLibraryViewport={active}
        puukLibraryCanUnpin={canUnpin}
        puukLibraryRows={rowEnds}
        puukLibraryBottomInset={bottomInset}
        onPuukLibraryDrag={handleLibraryDrag}
      >
        {list}
      </MenuView>
    );
  }
  return (
    <GestureDetector gesture={pan}>
      <View
        {...viewProps}
        collapsable={false}
        onTouchStartCapture={() => {
          source.value = null;
        }}
      >
        <GestureDetector gesture={scrollGesture}>{list}</GestureDetector>
        {preview && (
          <FloatingCard
            preview={preview}
            finger={finger}
            renderCollection={renderCollection}
          />
        )}
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  viewport: { flex: 1 },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginHorizontal: -gridGap / 2,
    rowGap: gridGap,
    marginBottom: gridMargin,
  },
  savedFilters: { marginBottom: gridGap },
  cell: { width: '50%', paddingHorizontal: gridGap / 2 },
  saved: { paddingBottom: 18 },
  hidden: { opacity: 0 },
  dimmed: { opacity: 0.35 },
  drop: {
    position: 'absolute',
    borderRadius: 12,
    borderWidth: 1,
    borderStyle: 'dashed',
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 6,
  },
  dropLabel: {
    color: libraryColors.text,
    fontSize: 14,
    fontWeight: '600',
    flexShrink: 1,
  },
  floating: {
    position: 'absolute',
    top: 0,
    left: 0,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 5 },
    shadowOpacity: 0.38,
    shadowRadius: 10,
  },
});

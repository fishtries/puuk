import { useTranslation } from '../../shared/localization/useLanguage';
import React, {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  useWindowDimensions,
} from 'react-native';
import Animated, { runOnJS, useAnimatedReaction, useReducedMotion, useSharedValue } from 'react-native-reanimated';
import { GestureDetector, FlatList } from 'react-native-gesture-handler';
import MaskedView from '@react-native-masked-view/masked-view';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import Svg, { Path } from 'react-native-svg';
import QueueItem from '../QueueItem';
import ArtistSelector from '../../shared/components/ArtistSelector';
import ShuffleIcon from '../../shared/components/ShuffleIcon';
import PlayerArtistLine from './PlayerArtistLine';
import PlayerHeader from './PlayerHeader';
import playerStyles, { QUEUE_COVER_SIZE, PLAYER_HEADER_CONTENT_GAP } from './playerStyles';
import { getTrackId } from '../../shared/domain/trackAdapter';
import { queueKey } from '../../utils/queueIdentity';

const DraggedCell = createContext(null);

function dragTarget(from, distance, rowHeight, count) {
  'worklet';
  return Math.max(0, Math.min(count - 1, from + Math.round(distance / rowHeight)));
}

const REPEAT_MODE_KEYS = { off: 'repeatOff', all: 'repeatAll', one: 'repeatOne' };
const QUEUE_ICON_PATHS = {
  repeat:
    'M2 11V9a3 3 0 0 1 3-3h16m-3-3 3 3-3 3M22 13v2a3 3 0 0 1-3 3H3m3-3-3 3 3 3',
  autoplay:
    'M14.75 9.25c1-1.15 2.05-1.75 3.5-1.75a4.5 4.5 0 0 1 0 9c-2.25 0-3.75-1.65-6.25-4.5S8 7.5 5.75 7.5a4.5 4.5 0 0 0 0 9c1.45 0 2.5-.6 3.5-1.75',
  clear:
    'M3 5.5h16M3 10.5h9M3 15.5h5 ' +
    'M14 20l-3.1-3.1a1 1 0 0 1 0-1.4l5.8-5.8a1 1 0 0 1 1.4 0l3.6 3.6a1 1 0 0 1 0 1.4L16.4 20H14Z ' +
    'M13.2 13.2l5 5M16.4 20H22',
};

function QueueActionIcon({ name, active }) {
  const size = name === 'autoplay' ? 26 : 24;
  const color = active ? '#242026' : 'rgba(255,255,255,0.9)';
  if (name === 'shuffle') return <ShuffleIcon size={size} color={color} />;
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={name === 'clear' ? 1.8 : 2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <Path d={QUEUE_ICON_PATHS[name]} />
    </Svg>
  );
}

function QueueCell({ index, style, children, ...props }) {
  const draggedIndex = useContext(DraggedCell);
  return (
    <View
      {...props}
      collapsable={false}
      style={[style, { zIndex: draggedIndex === index ? 10 : 0 }]}
    >
      {children}
    </View>
  );
}

const QueueRow = React.memo(function QueueRow({
  item, index, previous, next,
  playTrack, moveTrack, removeTrack,
  ...presentation
}) {
  const move = (delta) => {
    const target = delta < 0 ? previous : next;
    if (target) moveTrack?.(queueKey(item), queueKey(target));
  };
  return (
    <QueueItem
      {...presentation}
      item={item}
      queueIndex={index}
      onPress={() => playTrack(item, { source: 'queue', queueIndex: index })}
      onRemove={() => removeTrack?.(queueKey(item))}
      onMove={move}
      canMoveUp={Boolean(previous)}
      canMoveDown={Boolean(next)}
    />
  );
});

const QUEUE_MASK = (
  <LinearGradient
    colors={['black', 'black', 'transparent']}
    locations={[0, 0.92, 1]}
    style={StyleSheet.absoluteFill}
  />
);

function ModeButton({ label, icon, active, onPress, badge, disabled }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled }}
      style={[
        styles.mode,
        active && styles.modeActive,
        disabled && { opacity: 0.4 },
      ]}
    >
      <QueueActionIcon name={icon} active={active} />
      {badge && <Text style={styles.badge}>{badge}</Text>}
    </TouchableOpacity>
  );
}

function QueuePanel({
  queueAnimatedStyle,
  isQueueVisible,
  queueHeaderSwipeGesture,
  upNextQueue = [],
  playTrack,
  currentTrack,
  onArtistPress,
  onAlbumPress,
  onCloseQueue,
  onClose,
  menuActions,
  handleMenuAction,
  playbackRate,
  onCoverLayout,
  controls = {},
}) {
  const translate = useTranslation();
  const canClearQueue = upNextQueue.length > 0 && Boolean(controls.clear);
  const { fontScale } = useWindowDimensions();
  const rowHeight = Math.max(70, 56 * fontScale + 14);
  const list = useRef(null);
  const scroll = useRef(0);
  const viewport = useRef(0);
  const drag = useRef(null);
  const dragScroll = useSharedValue(0);
  const dragTranslation = useSharedValue(0);
  const [preview, setPreview] = useState(null);
  const [hasOpenedQueue, setHasOpenedQueue] = useState(isQueueVisible);
  const showQueueContent = isQueueVisible || hasOpenedQueue;
  const latest = useRef(upNextQueue);
  latest.current = upNextQueue;
  const latestControls = useRef(controls);
  latestControls.current = controls;

  useEffect(() => {
    if (isQueueVisible) setHasOpenedQueue(true);
  }, [isQueueVisible]);

  const cancelDrag = useCallback(() => {
    drag.current = null;
    dragScroll.value = 0;
    setPreview(null);
  }, [dragScroll]);
  useEffect(() => {
    cancelDrag();
  }, [upNextQueue, isQueueVisible, rowHeight, cancelDrag]);
  useEffect(
    () => () => {
      drag.current = null;
    },
    [],
  );

  const startDrag = useCallback(
    (key, from) => {
      const track = latest.current[from];
      if (!track || queueKey(track) !== key) return;
      drag.current = { key, from, scroll: scroll.current, queue: latest.current };
      dragScroll.value = 0;
      setPreview({
        key, from, to: from, edge: 0, height: viewport.current,
        top: from * rowHeight - scroll.current,
      });
    },
    [dragScroll, rowHeight],
  );
  const updateDrag = useCallback((key, to, edge) => {
    setPreview(current => current?.key === key && (current.to !== to || current.edge !== edge)
      ? { ...current, to, edge }
      : current);
  }, []);
  const { key: dragKey, from, top, height, edge } = preview ?? {};
  const count = upNextQueue.length;
  // Follow every touch on UI. Only crossing a row or an edge requires JS.
  useAnimatedReaction(
    () => {
      if (!dragKey) return null;
      const y = dragTranslation.value;
      const relativeY = top + y;
      let direction = 0;
      if (height && relativeY < 50) direction = -1;
      else if (height && relativeY > height - rowHeight - 50) direction = 1;
      return {
        key: dragKey,
        to: dragTarget(from, y + dragScroll.value, rowHeight, count),
        edge: direction,
      };
    },
    (next, previous) => {
      if (!next) return;
      const initial = next.key !== previous?.key;
      if (next.to !== (initial ? from : previous.to) || next.edge !== (initial ? 0 : previous.edge)) {
        runOnJS(updateDrag)(next.key, next.to, next.edge);
      }
    },
  );
  useEffect(() => {
    if (!edge) return;
    // Preserve the held-finger speed. Extra pan events must not accelerate it.
    const timer = setInterval(() => {
      const active = drag.current;
      if (active?.key !== dragKey) return;
      const max = Math.max(0, count * rowHeight - viewport.current);
      const next = Math.max(0, Math.min(max, scroll.current + edge * 10));
      if (next === scroll.current) return;
      scroll.current = next;
      dragScroll.value = next - active.scroll;
      list.current?.scrollToOffset({ offset: next, animated: false });
    }, 32);
    return () => clearInterval(timer);
  }, [edge, dragKey, count, rowHeight, dragScroll]);
  const endDrag = useCallback(
    (key, commit, translation) => {
      const active = drag.current;
      if (active?.key !== key) return;
      cancelDrag();
      if (!commit || !Number.isFinite(translation) || active.queue !== latest.current) return;
      // A fast release may precede the last preview reaction.
      const distance = translation + scroll.current - active.scroll;
      const to = dragTarget(active.from, distance, rowHeight, active.queue.length);
      if (to !== active.from) latestControls.current.move?.(key, queueKey(active.queue[to]));
    },
    [cancelDrag, rowHeight],
  );

  const handleListLayout = useCallback((event) => {
    viewport.current = event.nativeEvent.layout.height;
    if (drag.current) setPreview(current => current && { ...current, height: viewport.current });
  }, []);
  const handleListScroll = useCallback((event) => {
    scroll.current = event.nativeEvent.contentOffset.y;
    if (drag.current) dragScroll.value = scroll.current - drag.current.scroll;
  }, [dragScroll]);
  const getItemLayout = useCallback((_data, index) => ({
    length: rowHeight,
    offset: index * rowHeight,
    index,
  }), [rowHeight]);
  const { move, remove, autoplayEnabled, repeatMode } = controls;
  const reduceMotion = useReducedMotion();
  const [exits, setExits] = useState([]);
  const finishExit = useCallback(exit => {
    setExits(current => current.includes(exit) ? current.filter(row => row !== exit) : current);
  }, []);
  const removeRow = useCallback(key => {
    if (!remove) return;
    const queue = latest.current;
    const index = queue.findIndex(track => queueKey(track) === key);
    if (index < 0) return;
    const next = queue[index + 1];
    const exit = { item: queue[index], key, index, nextKey: next && queueKey(next), fadeOnly: reduceMotion };
    setExits(current => [...current.filter(row => row.key !== key), exit]);
    remove(key);
  }, [remove, reduceMotion]);

  // Keep the original keyed cell mounted until its visible height reaches zero.
  // Playback, taps and dragging still address indices in the live queue.
  const displayQueue = useMemo(() => {
    if (!exits.length) return upNextQueue;
    const rows = [...upNextQueue];
    for (let i = exits.length - 1; i >= 0; i--) {
      const exit = exits[i];
      if (rows.some(track => queueKey(track) === exit.key)) continue;
      const next = exit.nextKey ? rows.findIndex(track => queueKey(track) === exit.nextKey) : -1;
      rows.splice(next < 0 ? Math.min(exit.index, rows.length) : next, 0, exit.item);
    }
    return rows;
  }, [upNextQueue, exits]);
  const emptyList = useMemo(() => (
    <View style={styles.empty}>
      <Ionicons name={autoplayEnabled ? 'infinite' : 'list-outline'} size={32} color="rgba(255,255,255,0.5)" />
      <Text style={styles.emptyTitle}>{translate('queueEmpty')}</Text>
      <Text style={styles.emptyText}>
        {repeatMode !== 'off'
          ? translate('queueEmptyRepeat')
          : autoplayEnabled
            ? translate('queueEmptyAutoplay')
            : translate('queueEmptyPlayNext')}
      </Text>
    </View>
  ), [autoplayEnabled, repeatMode, translate]);

  const renderItem = useCallback(({ item, index: displayIndex }) => {
    const index = exits.length ? upNextQueue.indexOf(item) : displayIndex;
    const exit = index < 0 ? exits.find(row => row.item === item) : null;
    const from = preview?.from;
    const to = preview?.to;
    let shift = 0;
    if (from < to && index > from && index <= to) shift = -rowHeight;
    if (from > to && index >= to && index < from) shift = rowHeight;
    return (
      <QueueRow
        item={item}
        exit={exit}
        onExitEnd={finishExit}
        index={index}
        previous={upNextQueue[index - 1]}
        next={upNextQueue[index + 1]}
        playTrack={playTrack}
        moveTrack={move}
        removeTrack={removeRow}
        onArtistPress={onArtistPress}
        onAlbumPress={onAlbumPress}
        rowHeight={rowHeight}
        dragging={from === index}
        dragScroll={dragScroll}
        dragTranslation={dragTranslation}
        shift={shift}
        onDragStart={startDrag}
        onDragEnd={endDrag}
      />
    );
  }, [preview, rowHeight, upNextQueue, exits, finishExit, playTrack, move, removeRow, onArtistPress,
    onAlbumPress, dragScroll, dragTranslation, startDrag, endDrag]);

  return (
    <Animated.View
      style={[StyleSheet.absoluteFill, queueAnimatedStyle]}
      pointerEvents={isQueueVisible ? 'auto' : 'none'}
      accessibilityElementsHidden={!isQueueVisible}
    >
      <View style={styles.container}>
        <GestureDetector gesture={queueHeaderSwipeGesture}>
          <Animated.View>
            {showQueueContent && (
              <View style={styles.headerOverlay} pointerEvents="box-none">
                <PlayerHeader
                  styles={playerStyles}
                  handleClose={onClose}
                  displayTitle={currentTrack?.title}
                  menuActions={menuActions}
                  handleMenuAction={handleMenuAction}
                />
              </View>
            )}
            <View style={{ height: 11 + PLAYER_HEADER_CONTENT_GAP }} pointerEvents="none" />
            <View
              style={styles.nowPlaying}
              onLayout={(event) => {
                const { x, y, height } = event.nativeEvent.layout;
                onCoverLayout?.({ x, y: y + (height - QUEUE_COVER_SIZE) / 2, width: QUEUE_COVER_SIZE, height: QUEUE_COVER_SIZE });
              }}
            >
              <TouchableOpacity
                onPress={onCloseQueue}
                accessibilityRole="button"
                accessibilityLabel={translate('backToCover')}
              >
                {/* The full player's existing cover moves into this hit area. */}
                <View style={styles.currentCover} />
              </TouchableOpacity>
              <View style={styles.currentInfo}>
                <Text numberOfLines={1} style={styles.currentTitle}>
                  {currentTrack?.title}
                </Text>
                <PlayerArtistLine playbackRate={playbackRate}>
                  <ArtistSelector
                    entity={currentTrack}
                    identity={getTrackId(currentTrack)}
                    display={currentTrack?.artist}
                    onSelect={onArtistPress}
                    onAlbumSelect={onAlbumPress}
                    controlStyle={playerStyles.artistButton}
                    textStyle={styles.currentArtist}
                    numberOfLines={1}
                    triggerTestID="queue-artist-button"
                  />
                </PlayerArtistLine>
              </View>
            </View>
          </Animated.View>
        </GestureDetector>
        {showQueueContent && (
          <>
            <View style={styles.modes}>
              <ModeButton
                label={
                  controls.shuffleEnabled
                    ? translate('disableShuffle')
                    : translate('shuffleQueue')
                }
                icon="shuffle"
                active={controls.shuffleEnabled}
                onPress={controls.toggleShuffle}
                disabled={upNextQueue.length < 2 && !controls.shuffleEnabled}
              />
              <ModeButton
                label={translate('repeatMode', {
                  mode: translate(REPEAT_MODE_KEYS[controls.repeatMode] ?? 'repeatOff'),
                })}
                icon="repeat"
                badge={controls.repeatMode === 'one' ? '1' : null}
                active={controls.repeatMode && controls.repeatMode !== 'off'}
                onPress={controls.cycleRepeatMode}
              />
              <ModeButton
                label={
                  controls.autoplayEnabled
                    ? translate('disableAutoplay')
                    : translate('enableAutoplay')
                }
                icon="autoplay"
                active={controls.autoplayEnabled}
                onPress={controls.toggleAutoplay}
              />
              <TouchableOpacity
                onPress={controls.clear}
                disabled={!canClearQueue}
                accessibilityRole="button"
                accessibilityLabel={translate('clearQueue')}
                accessibilityState={{ disabled: !canClearQueue }}
                style={[
                  styles.mode,
                  styles.clearQueue,
                  !canClearQueue && { opacity: 0.4 },
                ]}
              >
                <QueueActionIcon name="clear" />
              </TouchableOpacity>
            </View>
            <DraggedCell.Provider value={preview?.from}>
              <MaskedView style={styles.list} maskElement={QUEUE_MASK}>
                <FlatList
                  ref={list}
                  data={displayQueue}
                  extraData={preview}
                  keyExtractor={queueKey}
                  CellRendererComponent={QueueCell}
                  scrollEnabled={!preview}
                  removeClippedSubviews={false}
                  onLayout={handleListLayout}
                  onScroll={handleListScroll}
                  scrollEventThrottle={16}
                  getItemLayout={exits.length ? undefined : getItemLayout}
                  showsVerticalScrollIndicator={false}
                  contentContainerStyle={styles.listContent}
                  ListEmptyComponent={emptyList}
                  renderItem={renderItem}
                />
              </MaskedView>
            </DraggedCell.Provider>
            {controls.undoMessage && (
              <View style={styles.notice} accessibilityLiveRegion="polite">
                <Text style={styles.noticeText}>{controls.undoMessage}</Text>
                <TouchableOpacity
                  onPress={controls.undo}
                  style={styles.undo}
                  accessibilityRole="button"
                >
                  <Text style={styles.undoText}>{translate('undo')}</Text>
                </TouchableOpacity>
              </View>
            )}
          </>
        )}
      </View>
    </Animated.View>
  );
}

export default React.memo(QueuePanel);

const styles = StyleSheet.create({
  container: { flex: 1, paddingBottom: 4 },
  headerOverlay: { position: 'absolute', top: 0, left: 0, right: 0, zIndex: 2 },
  nowPlaying: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 14,
    paddingRight: 44,
    gap: 12,
  },
  currentCover: {
    width: QUEUE_COVER_SIZE,
    height: QUEUE_COVER_SIZE,
  },
  currentInfo: { flex: 1, minWidth: 0 },
  currentTitle: { ...playerStyles.titleText, fontSize: 19 },
  currentArtist: {
    ...playerStyles.artistText,
    fontSize: 15,
  },
  modes: { flexDirection: 'row', gap: 12, marginBottom: 10 },
  mode: {
    flex: 1,
    height: 44,
    borderRadius: 11,
    backgroundColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
  },
  modeActive: { backgroundColor: 'rgba(255,255,255,0.85)' },
  clearQueue: { flex: 0, width: 44 },
  badge: { fontSize: 12, fontWeight: '800', color: '#242026', marginLeft: 2 },
  list: { flex: 1 },
  listContent: { paddingBottom: 30, flexGrow: 1 },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
    gap: 8,
  },
  emptyTitle: { color: 'white', fontSize: 18, fontWeight: '600' },
  emptyText: {
    color: 'rgba(255,255,255,0.6)',
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
  },
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  noticeText: { color: 'white', fontSize: 14 },
  undo: { minHeight: 44, justifyContent: 'center' },
  undoText: { color: 'white', fontSize: 15, fontWeight: '600' },
});

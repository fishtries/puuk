import React, { useEffect, useMemo, useRef } from 'react';
import { Image, PanResponder, Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  withRepeat,
  cancelAnimation,
} from 'react-native-reanimated';

// Two transparent renders per source SVG, including its masked, directional
// blur and wisps. Each frame includes 40% bleed on every edge.
const frames = [
  [
    require('../../assets/your-mix/orbit/0-0.png'),
    require('../../assets/your-mix/orbit/0-1.png'),
  ],
  [
    require('../../assets/your-mix/orbit/1-0.png'),
    require('../../assets/your-mix/orbit/1-1.png'),
  ],
  [
    require('../../assets/your-mix/orbit/2-0.png'),
    require('../../assets/your-mix/orbit/2-1.png'),
  ],
  [
    require('../../assets/your-mix/orbit/3-0.png'),
    require('../../assets/your-mix/orbit/3-1.png'),
  ],
  [
    require('../../assets/your-mix/orbit/4-0.png'),
    require('../../assets/your-mix/orbit/4-1.png'),
  ],
  [
    require('../../assets/your-mix/orbit/5-0.png'),
    require('../../assets/your-mix/orbit/5-1.png'),
  ],
  [
    require('../../assets/your-mix/orbit/6-0.png'),
    require('../../assets/your-mix/orbit/6-1.png'),
  ],
];
const colors = [
  '#ffdab9',
  '#efb9c2',
  '#a6dbd9',
  '#cce795',
  '#b1c6e6',
  '#f2bea4',
  '#cdbbe8',
];

function wrap(value, count) {
  'worklet';
  return ((((value + count / 2) % count) + count) % count) - count / 2;
}

export function orbitPoint(offset, width) {
  'worklet';
  const k = Math.abs(offset);
  const angle = (offset * 17 * Math.PI) / 180;
  return {
    x: width * 1.05 * Math.sin(angle),
    y: width * 1.05 * (Math.cos(angle) - 1),
    size:
      width * (0.194 - 0.0535 * Math.min(1, k) - 0.0335 * Math.max(0, k - 1)),
    opacity: Math.max(0, 1 - Math.max(0, k - 2.01) * 2.1),
  };
}

function OrbitItem({
  item,
  index,
  count,
  width,
  position,
  selected,
  onSelect,
  onChoose,
  phase,
}) {
  const frame = frames[item.art];
  const motion = useAnimatedStyle(() => {
    const offset = wrap(index - position.value, count);
    const { x, y, size, opacity } = orbitPoint(offset, width);
    return {
      opacity,
      transform: [
        { translateX: x },
        { translateY: y },
        { scale: size / (width * 0.194) },
      ],
    };
  });
  const shimmer = useAnimatedStyle(() => ({
    opacity: index % 2 ? phase.value : 1 - phase.value,
  }));
  const distance = Math.abs(wrap(index - selected, count));
  const active = distance === 0;
  return (
    <Animated.View
      style={[
        styles.item,
        {
          width: width * 0.29,
          height: width * 0.194,
          left: width * 0.355,
          top: width * 0.248,
        },
        motion,
      ]}
      pointerEvents={distance > 1 ? 'none' : 'box-none'}
      accessibilityElementsHidden={distance > 1}
    >
      <Pressable
        testID={'mood-' + (item.id ?? 'wave')}
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        accessibilityLabel={item.name}
        onPress={() => onSelect(item.id)}
        accessibilityHint={item.genreHint}
        onLongPress={item.genreHint ? onChoose : undefined}
        hitSlop={{ top: 10, bottom: width * 0.08, left: 3, right: 3 }}
        style={styles.button}
      >
        <View
          style={{ height: width * 0.194 * 1.8, width: width * 0.194 * 1.8 }}
        >
          <Image accessible={false} source={frame[0]} style={styles.image} />
          <Animated.View style={[StyleSheet.absoluteFill, shimmer]}>
            <Image accessible={false} source={frame[1]} style={styles.image} />
          </Animated.View>
        </View>
      </Pressable>
      {distance <= 1 && (
        <View
          pointerEvents="none"
          style={[
            styles.row,
            {
              top: width * (active ? 0.2247 : 0.2233),
              opacity: active ? 1 : 0.86,
            },
          ]}
        >
          {active && (
            <View
              style={[
                styles.meter,
                { gap: width * 0.0047, marginRight: width * 0.0128 },
              ]}
            >
              {[0.5, 1, 0.65, 0.86].map((h) => (
                <View
                  key={h}
                  style={{
                    height: width * 0.0335 * h,
                    width: width * 0.0057,
                    borderRadius: 2,
                    backgroundColor: colors[item.art],
                  }}
                />
              ))}
            </View>
          )}
          <Animated.Text
            numberOfLines={1}
            adjustsFontSizeToFit
            maxFontSizeMultiplier={1.1}
            style={[
              styles.name,
              {
                fontSize: width * (active ? 0.0398 : 0.0487),
                lineHeight: width * (active ? 0.0418 : 0.0511),
              },
            ]}
          >
            {item.name}
          </Animated.Text>
        </View>
      )}
    </Animated.View>
  );
}

export default function MixOrbit({
  items,
  selectedId,
  width,
  onSelect,
  onChoose,
  reduceMotion,
  paused,
}) {
  const selected = Math.max(
    0,
    items.findIndex((item) => item.id === selectedId),
  );
  const count = items.length;
  const position = useSharedValue(selected);
  const target = useRef(selected);
  const phase = useSharedValue(0);
  useEffect(() => {
    if (paused || reduceMotion) return;
    phase.value = 0;
    phase.value = withRepeat(withTiming(1, { duration: 6400 }), -1, true);
    return () => cancelAnimation(phase);
  }, [paused, reduceMotion, phase]);
  useEffect(() => {
    target.current += wrap(selected - target.current, count);
    position.value = reduceMotion
      ? target.current
      : withTiming(target.current, { duration: 330 });
  }, [position, selected, count, reduceMotion]);
  const pan = useMemo(() => {
    const reset = () => {
      position.value = reduceMotion
        ? target.current
        : withTiming(target.current, { duration: 220 });
    };
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_, g) =>
        Math.abs(g.dx) > 7 && Math.abs(g.dx) > 1.3 * Math.abs(g.dy),
      onPanResponderMove: (_, g) => {
        if (!reduceMotion)
          position.value =
            target.current - Math.max(-1, Math.min(1, g.dx / (width * 0.307)));
      },
      onPanResponderRelease: (_, g) => {
        if (Math.abs(g.dx) < width * 0.1 && Math.abs(g.vx) < 0.45)
          return reset();
        onSelect(items[(selected + (g.dx < 0 ? 1 : -1) + count) % count].id);
      },
      onPanResponderTerminate: reset,
    });
  }, [items, count, onSelect, position, reduceMotion, selected, width]);
  return (
    <View
      testID="your-mix-moods"
      style={[styles.orbit, { height: width * 0.52 }]}
      {...pan.panHandlers}
    >
      {items.map((item, index) => (
        <OrbitItem
          key={item.id ?? 'wave'}
          {...{
            item,
            index,
            count,
            width,
            position,
            selected,
            onSelect,
            onChoose,
            phase,
          }}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  orbit: { position: 'absolute', bottom: 0, width: '100%' },
  item: { position: 'absolute', alignItems: 'center' },
  button: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  image: { width: '100%', height: '100%' },
  row: {
    position: 'absolute',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
  },
  meter: { flexDirection: 'row', alignItems: 'center' },
  name: {
    flexShrink: 1,
    fontWeight: '600',
    color: 'white',
    textTransform: 'lowercase',
    letterSpacing: -0.15,
    textShadowColor: 'black',
    textShadowRadius: 4,
    textShadowOffset: { width: 0, height: 1 },
  },
});

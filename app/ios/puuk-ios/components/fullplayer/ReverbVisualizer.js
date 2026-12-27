import React, { useEffect, useState } from 'react';
import { AccessibilityInfo, StyleSheet, View } from 'react-native';
import useAppActive from '../../hooks/useAppActive';
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedProps,
  useDerivedValue,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import Svg, {
  Circle,
  Defs,
  Ellipse,
  Path,
  RadialGradient,
  Rect,
  Stop,
} from 'react-native-svg';
import { DEFAULT_REVERB_SETTINGS } from '../../utils/reverb';

export const REVERB_VISUAL_HEIGHT = 132;
const WIDTH = 280;
const CAMERA_DISTANCE = 205;
const PITCH_SIN = Math.sin(Math.PI / 7);
const PITCH_COS = Math.cos(Math.PI / 7);
const TAU = 2 * Math.PI;
const SIDES = 18;
const AnimatedPath = Animated.createAnimatedComponent(Path);

function project(radius, y, angle, floor) {
  'worklet';
  const z = radius * Math.sin(angle);
  const depth = y * PITCH_SIN + z * PITCH_COS;
  const scale = CAMERA_DISTANCE / (CAMERA_DISTANCE - depth);
  const x = WIDTH / 2 + radius * Math.cos(angle) * scale;
  const screenY = floor - (y * PITCH_COS - z * PITCH_SIN) * scale;
  return `${x.toFixed(2)} ${screenY.toFixed(2)}`;
}

// Project a slightly oval room around its vertical axis. Group struts by depth
// so the whole mesh needs just three native path updates per frame.
function chamber(angle, radius, height, floor, twist) {
  'worklet';
  let rims = '',
    base = '',
    front = '',
    back = '';
  for (let i = 0; i < SIDES; i++) {
    const theta = (i / SIDES) * TAU;
    const r = radius * (1 + 0.09 * Math.cos(2 * theta));
    const a = angle + theta;
    const top = project(r, height, a + twist, floor);
    const bottom = project(r * 0.78, 0, a, floor);
    const command = i === 0 ? 'M' : 'L';
    rims += command + top;
    base += command + bottom;
    const strut = 'M' + bottom + 'L' + top;
    if (Math.sin(a + twist / 2) >= 0) front += strut;
    else back += strut;
  }
  return { rims: rims + 'Z' + base + 'Z', front, back };
}

const ReverbVisualizer = React.memo(function ReverbVisualizer({
  mix,
  settings = DEFAULT_REVERB_SETTINGS,
  disabled,
}) {
  // Each opening mounts a new room. Keep it still until iOS replies, and
  // let a newer event take precedence over that first asynchronous read.
  const [reducedMotion, setReducedMotion] = useState(true);
  useEffect(() => {
    let useInitialSetting = true;
    const subscription = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      (enabled) => {
        useInitialSetting = false;
        setReducedMotion(enabled);
      },
    );
    AccessibilityInfo.isReduceMotionEnabled().then(
      (enabled) => {
        if (useInitialSetting) setReducedMotion(enabled);
      },
      () => {},
    );
    return () => {
      useInitialSetting = false;
      subscription.remove();
    };
  }, []);
  const angle = useSharedValue(0);
  const active = useAppActive();
  useEffect(() => {
    if (disabled || reducedMotion || !active) return;
    angle.value = 0;
    angle.value = withRepeat(
      withTiming(TAU, { duration: 18000, easing: Easing.linear }),
      -1,
      false,
      undefined,
      // The live iOS setting above supersedes Reanimated's startup value.
      ReduceMotion.Never,
    );
    return () => cancelAnimation(angle);
  }, [active, angle, disabled, reducedMotion]);

  const spread = Math.sqrt(mix / 100);
  const radius = (32 + 0.34 * settings.roomSize) * (0.7 + 0.3 * spread);
  const height =
    (42 + 30 * Math.sqrt((settings.decayTenths - 2) / 38)) *
    (0.78 + 0.22 * spread);
  const floor = REVERB_VISUAL_HEIGHT / 2 + height * 0.4;
  const light =
    (0.48 + 0.52 * spread) * (0.55 + (0.45 * settings.brightness) / 100);
  const gap = settings.preDelayMs / 120;
  const reflection = 6 + gap * radius * 0.55;
  const mesh = useDerivedValue(() =>
    chamber(angle.value, radius, height, floor, gap * 0.48),
  );
  const rimProps = useAnimatedProps(() => ({ d: mesh.value.rims }));
  const frontProps = useAnimatedProps(() => ({ d: mesh.value.front }));
  const backProps = useAnimatedProps(() => ({ d: mesh.value.back }));

  return (
    <View
      style={styles.stage}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID="reverb-visualizer"
    >
      <Svg
        width="100%"
        height={REVERB_VISUAL_HEIGHT}
        viewBox={`0 0 ${WIDTH} ${REVERB_VISUAL_HEIGHT}`}
      >
        <Defs>
          <RadialGradient
            id="reverb-room-light"
            cx="50%"
            cy="50%"
            rx="45%"
            ry="74%"
          >
            <Stop offset="0" stopColor="#9c78ff" stopOpacity={light * 0.65} />
            <Stop offset="1" stopColor="#6550ba" stopOpacity={0} />
          </RadialGradient>
        </Defs>
        <Rect
          width={WIDTH}
          height={REVERB_VISUAL_HEIGHT}
          fill="url(#reverb-room-light)"
        />
        {!disabled && (
          <>
            <AnimatedPath
              animatedProps={backProps}
              fill="none"
              stroke="#bca7fe"
              strokeOpacity={light * 0.52}
              strokeWidth={1}
            />
            <Ellipse
              cx={WIDTH / 2}
              cy={floor}
              rx={reflection}
              ry={reflection * PITCH_SIN}
              fill="none"
              stroke="#c8b9ff"
              strokeOpacity={light * 0.8}
            />
            <AnimatedPath
              animatedProps={frontProps}
              fill="none"
              stroke="#e7ddff"
              strokeOpacity={light}
              strokeWidth={1.25}
            />
            <AnimatedPath
              testID="reverb-chamber-rim"
              animatedProps={rimProps}
              fill="none"
              stroke="#f4eeff"
              strokeOpacity={light}
              strokeWidth={1.5}
              strokeLinejoin="round"
            />
          </>
        )}
        <Circle
          cx={WIDTH / 2}
          cy={floor}
          r={5 + 4 * spread}
          fill="#a992ff"
          opacity={0.13 + light * 0.18}
        />
        <Circle cx={WIDTH / 2} cy={floor} r={2.6} fill="#f3edff" />
      </Svg>
    </View>
  );
});

export default ReverbVisualizer;

const styles = StyleSheet.create({
  stage: {
    height: REVERB_VISUAL_HEIGHT,
    marginHorizontal: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#3c364a',
    backgroundColor: '#191720',
    overflow: 'hidden',
  },
});

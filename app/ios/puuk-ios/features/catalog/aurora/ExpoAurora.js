import React, { useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { GLView } from 'expo-gl';
import { createRenderer } from './renderer';

const ExpoAurora = React.memo(function ExpoAurora({
  index,
  isPlaying = false,
  paused = false,
  frameIntervalMs = 0,
  onReady,
  onFailure,
  style,
  ...props
}) {
  const selected = useRef(index);
  const playback = useRef(isPlaying);
  const frameIntervalRef = useRef(frameIntervalMs);
  const onReadyRef = useRef(onReady);
  const rendererRef = useRef({
    context: null,
    render: null,
    start: 0,
    lastTime: null,
    lastRenderTime: null,
    pausedMs: 0,
    wasPaused: false,
    readyReported: false,
  });
  const [context, setContext] = useState(null);

  useEffect(() => {
    selected.current = index;
    playback.current = isPlaying;
    frameIntervalRef.current = frameIntervalMs;
    onReadyRef.current = onReady;
  }, [index, isPlaying, frameIntervalMs, onReady]);

  useEffect(() => {
    if (!context) return;
    if (paused) {
      rendererRef.current.wasPaused = true;
      return;
    }
    let request;
    const frame = (time) => {
      try {
        const state = rendererRef.current;
        if (state.context !== context || !state.render) {
          state.context = context;
          state.render = createRenderer(context, selected.current);
          state.start = time;
          state.lastTime = null;
          state.lastRenderTime = null;
          state.pausedMs = 0;
          state.wasPaused = false;
          state.readyReported = false;
        } else if (state.wasPaused) {
          if (state.lastTime !== null) {
            state.pausedMs += Math.max(0, time - state.lastTime);
          }
          state.wasPaused = false;
          state.lastRenderTime = null;
        }

        const minInterval = frameIntervalRef.current;
        if (
          minInterval > 0 &&
          state.lastRenderTime !== null &&
          time - state.lastRenderTime < minInterval - 1
        ) {
          request = requestAnimationFrame(frame);
          return;
        }

        const elapsed = time - state.start - state.pausedMs;
        state.render(elapsed, selected.current, playback.current);
        state.lastTime = time;
        state.lastRenderTime = time;
        if (!state.readyReported) {
          state.readyReported = true;
          onReadyRef.current?.();
        }
        request = requestAnimationFrame(frame);
      } catch (error) {
        console.warn('Aurora rendering failed', error);
        onFailure(true);
      }
    };
    request = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(request);
  }, [context, paused, onFailure]);

  const containerStyle = useMemo(() => [style, styles.clip], [style]);

  return (
    <View {...props} style={containerStyle}>
      <View style={styles.scaler}>
        <GLView
          style={styles.surface}
          msaaSamples={0}
          onContextCreate={setContext}
        />
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  clip: {
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Keep GLView at half resolution (~560x740 on @3x, still 2x sharper than the
  // 288x304 scene FBO) and upscale on the GPU compositor with zero extra shader cost.
  scaler: {
    width: '50%',
    height: '50%',
    transform: [{ scale: 2 }],
  },
  surface: {
    width: '100%',
    height: '100%',
  },
});

export default ExpoAurora;

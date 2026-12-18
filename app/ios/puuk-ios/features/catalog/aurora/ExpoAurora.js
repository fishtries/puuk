import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { GLView, getWorkletContext } from 'expo-gl';
import { useFrameCallback, useSharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { createRenderer } from './renderer';

// Both runtimes own their own GL wrapper. Keep GPU objects and the clock on
// that wrapper so they never cross threads or survive the surface.
function drawFrame(gl, time, resume, controls) {
  'worklet';
  const { index, isPlaying, loading, frameIntervalMs } = controls;
  const first = !gl.puukAurora;
  if (first) {
    gl.puukAurora = { render: createRenderer(gl, index), elapsed: 0, lastTime: null };
  }
  const state = gl.puukAurora;
  if (!resume && state.lastTime !== null) {
    const delta = time - state.lastTime;
    if (delta < frameIntervalMs - 1) {
      // A short load can start and finish between two rendered frames.
      if (loading) state.pendingLoad = true;
      return false;
    }
    // A delayed playback callback must not fast-forward the folds or the
    // genre blend. Allow a normal 30 Hz display tick with the 32 ms limiter.
    state.elapsed += Math.min(delta, Math.max(1000 / 30, frameIntervalMs));
  }
  state.render(state.elapsed, index, isPlaying, loading || !!state.pendingLoad);
  state.pendingLoad = false;
  state.lastTime = time;
  return first;
}

function UIFrames({ contextId, controls, onReady, onFallback }) {
  const inputs = useSharedValue(controls);
  const stopped = useSharedValue(false);
  useEffect(() => {
    inputs.value = controls;
  }, [inputs, controls]);

  useFrameCallback(useCallback(({ timestamp, timeSincePreviousFrame }) => {
    'worklet';
    if (stopped.value) return;
    try {
      const gl = getWorkletContext(contextId);
      if (gl) {
        if (drawFrame(gl, timestamp, timeSincePreviousFrame === null, inputs.value)) {
          scheduleOnRN(onReady);
        }
        return;
      }
    } catch (error) {
      console.warn('Aurora worklet unavailable', String(error));
    }
    stopped.value = true;
    scheduleOnRN(onFallback, contextId);
  }, [contextId, inputs, stopped, onReady, onFallback]));
  return null;
}

const ExpoAurora = React.memo(function ExpoAurora({
  index,
  isPlaying = false,
  loading = false,
  paused = false,
  frameIntervalMs = 0,
  onReady,
  onFailure,
  style,
  ...props
}) {
  const [context, setContext] = useState(null);
  const [fallbackId, setFallbackId] = useState(null);
  const contextId = context?.contextId;
  const useUI = typeof getWorkletContext === 'function' && contextId != null && fallbackId !== contextId;
  const controls = useMemo(
    () => ({ index, isPlaying, loading, frameIntervalMs }),
    [index, isPlaying, loading, frameIntervalMs],
  );
  const controlsRef = useRef(controls);
  const onReadyRef = useRef(onReady);
  const reportReady = useCallback(() => onReadyRef.current?.(), []);
  useEffect(() => {
    controlsRef.current = controls;
    onReadyRef.current = onReady;
  }, [controls, onReady]);

  // Expo builds without a worklet context keep the original JS frame loop.
  useEffect(() => {
    if (!context || paused || useUI) return;
    let request;
    let resume = true;
    const frame = (time) => {
      try {
        if (drawFrame(context, time, resume, controlsRef.current)) reportReady();
        resume = false;
        request = requestAnimationFrame(frame);
      } catch (error) {
        console.warn('Aurora rendering failed', error);
        onFailure(true);
      }
    };
    request = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(request);
  }, [context, paused, useUI, onFailure, reportReady]);

  const containerStyle = useMemo(() => [style, styles.clip], [style]);

  return (
    <View {...props} style={containerStyle}>
      <View style={styles.scaler}>
        <GLView
          style={styles.surface}
          msaaSamples={0}
          enableExperimentalWorkletSupport={typeof getWorkletContext === 'function'}
          onContextCreate={setContext}
        />
      </View>
      {useUI && !paused && (
        <UIFrames
          key={contextId}
          contextId={contextId}
          controls={controls}
          onReady={reportReady}
          onFallback={setFallbackId}
        />
      )}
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

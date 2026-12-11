import React, { useEffect, useRef, useState } from 'react';
import { GLView } from 'expo-gl';
import { createRenderer } from './renderer';

const ExpoAurora = React.memo(function ExpoAurora({
  index,
  isPlaying = false,
  paused = false,
  onFailure,
  ...props
}) {
  const selected = useRef(index);
  const playback = useRef(isPlaying);
  const rendererRef = useRef({ context: null, render: null, start: 0 });
  const [context, setContext] = useState(null);
  useEffect(() => {
    selected.current = index;
    playback.current = isPlaying;
  }, [index, isPlaying]);

  useEffect(() => {
    if (!context || paused) return;
    let request;
    const frame = (time) => {
      try {
        const state = rendererRef.current;
        if (state.context !== context || !state.render) {
          state.context = context;
          state.render = createRenderer(context, selected.current);
          state.start = time;
        }
        state.render(time - state.start, selected.current, playback.current);
        request = requestAnimationFrame(frame);
      } catch (error) {
        console.warn('Aurora rendering failed', error);
        onFailure(true);
      }
    };
    request = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(request);
  }, [context, paused, onFailure]);

  return <GLView {...props} msaaSamples={0} onContextCreate={setContext} />;
});

export default ExpoAurora;

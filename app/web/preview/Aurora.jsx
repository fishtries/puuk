import React, { memo, useEffect, useRef } from 'react';
import { createRenderer } from '../../ios/puuk-ios/features/catalog/aurora/renderer';

// Same slots as the iOS catalog. The catalog itself depends on React Native.
const slots = { Электроника: 1, 'Хип-хоп': 2, Поп: 3, Латино: 4, Эмбиент: 5, Рок: 6 };

export const Aurora = memo(function Aurora({ name, slot, playing, loading, pattern }) {
  const canvas = useRef(null);
  const controls = useRef(null);
  const index = slot ?? slots[name] ?? 0;
  useEffect(() => {
    controls.current = { index, playing, loading: loading || controls.current?.loading };
  }, [index, playing, loading]);

  useEffect(() => {
    const surface = canvas.current;
    const preference = matchMedia('(prefers-reduced-motion: reduce)');
    const gl = surface.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) return;
    // Expo requires explicit presentation. Browsers present at the end of a frame.
    gl.endFrameEXP = () => {};
    let draw;
    let frame;
    let last;
    let elapsed = 0;
    let visible = false;
    function stop() {
      cancelAnimationFrame(frame);
      last = undefined;
    }
    function paint(now) {
      if (last === undefined || now - last >= 31) {
        if (last !== undefined) elapsed += Math.min(now - last, 1000 / 30);
        last = now;
        const state = controls.current;
        try {
          draw(elapsed, state.index, state.playing, state.loading);
          state.loading = false;
          if (!surface.hasAttribute('data-ready')) surface.setAttribute('data-ready', '');
        } catch (error) {
          fail(error);
          return;
        }
      }
      frame = requestAnimationFrame(paint);
    }
    function sync() {
      stop();
      if (!visible || document.hidden || preference.matches) return;
      if (!draw) {
        try {
          draw = createRenderer(gl, controls.current.index, pattern);
        } catch (error) {
          fail(error);
          return;
        }
      }
      frame = requestAnimationFrame(paint);
    }
    function fail(error) {
      stop();
      draw = null;
      surface.removeAttribute('data-ready');
      if (error) console.warn('Puuk Aurora', error);
    }
    function lost(event) {
      event.preventDefault();
      fail();
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(surface);
    document.addEventListener('visibilitychange', sync);
    surface.addEventListener('webglcontextlost', lost);
    surface.addEventListener('webglcontextrestored', sync);
    preference.addEventListener('change', sync);
    return () => {
      stop();
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
      surface.removeEventListener('webglcontextlost', lost);
      surface.removeEventListener('webglcontextrestored', sync);
      preference.removeEventListener('change', sync);
      if (!surface.isConnected) gl.getExtension('WEBGL_lose_context')?.loseContext();
      surface.removeAttribute('data-ready');
    };
  }, [pattern]);
  return (
    <canvas
      ref={canvas}
      className="aurora"
      width="640"
      height="740"
      aria-hidden="true"
      data-personal={index === 0}
    />
  );
});

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import Svg, { Defs, Path } from 'react-native-svg';
import { Image, PixelRatio, StyleSheet, View } from 'react-native';
import { getBoundaryTotalLength } from '../../../utils/boundaryGeometry';
import GlowTrackBoundary from '../GlowTrackBoundary';

test('reuses the filtered SVG for subpixel ticks and updates for progress, seeks and track colors', () => {
  let renderer;
  const render = (currentTime, accentColor = '#FFDAB9') =>
    <GlowTrackBoundary currentTime={currentTime} duration={1000} width={390} accentColor={accentColor} />;
  act(() => { renderer = TestRenderer.create(render(150)); });
  const initial = renderer.root.findAllByType(Svg).at(-1).props;
  const definitions = renderer.root.findByType(Defs).props;
  const offset = () => renderer.root.findAllByType(Path)
    .find(node => node.props.strokeDashoffset !== undefined)?.props.strokeDashoffset;
  const middleOffset = offset();
  act(() => { renderer.update(render(150.000001)); });
  expect(renderer.root.findAllByType(Svg).at(-1).props).toBe(initial);
  act(() => { renderer.update(render(225)); });
  expect(offset()).toBeLessThan(middleOffset);
  expect(renderer.root.findByType(Defs).props).toBe(definitions);
  act(() => { renderer.update(render(50)); });
  expect(offset()).toBeGreaterThan(middleOffset);
  expect(renderer.root.findByType(Defs).props).toBe(definitions);
  const beforeColor = renderer.root.findAllByType(Svg).at(-1).props;
  act(() => { renderer.update(render(50, '#ff0000')); });
  expect(renderer.root.findAllByType(Svg).at(-1).props).not.toBe(beforeColor);
  expect(renderer.root.findByType(Defs).props).not.toBe(definitions);
  act(() => { renderer.update(render(1000)); });
  expect(offset()).toBe(0);
  act(() => { renderer.update(render(0)); });
  expect(offset()).toBeUndefined();
  act(() => { renderer.unmount(); });
});

test('a short track can still cross a physical pixel on every 100ms audio tick', () => {
  const density = jest.spyOn(PixelRatio, 'get').mockReturnValue(3);
  let renderer;
  const render = time => <GlowTrackBoundary currentTime={time} duration={104.856} width={390} />;
  try {
    act(() => { renderer = TestRenderer.create(render(20)); });
    let previous = renderer.root.findAllByType(Svg).at(-1).props;
    let changes = 0;
    for (let i = 1; i <= 10; i++) {
      act(() => { renderer.update(render(20 + i * 0.1)); });
      const current = renderer.root.findAllByType(Svg).at(-1).props;
      if (current !== previous) changes++;
      previous = current;
    }
    expect(changes).toBe(10);
  } finally {
    act(() => { renderer?.unmount(); });
    density.mockRestore();
  }
});

test.each([[320, 2], [375, 3], [430, 3]])(
  'moves only the parent view in physical pixels on the straight track at %dpt @%dx',
  (width, scale) => {
    const density = jest.spyOn(PixelRatio, 'get').mockReturnValue(scale);
    let renderer;
    const render = (time, accentColor) => (
      <GlowTrackBoundary currentTime={time} duration={100} width={width} accentColor={accentColor} />
    );
    const svg = () => renderer.root.findAllByType(Svg).map(node => node.props);
    const styles = () => renderer.root.findAllByType(View).map(node => StyleSheet.flatten(node.props.style));
    const layers = () => renderer.root.findAllByType(Path).map(node => node.props);
    try {
      act(() => { renderer = TestRenderer.create(render(50)); });
      const surfaces = svg();
      expect(surfaces).toHaveLength(3);
      const [fixed, viewport] = styles().filter(style => style?.overflow === 'hidden');
      expect(fixed.width).toBe(viewport.left);
      const paths = layers();
      expect(paths.filter(path => path.strokeDashoffset === undefined)).toHaveLength(1);
      const progress = paths.filter(path => path.strokeDashoffset !== undefined);
      expect(progress).toHaveLength(8);
      expect(progress.filter(path => path.filter)).toHaveLength(4);
      expect(progress.every(path => path.strokeLinecap === 'round')).toBe(true);
      const reference = progress[0].strokeDashoffset;
      expect(progress.every(path => path.strokeDashoffset === reference)).toBe(true);
      for (const time of [50, 50.1, 50.2, 45, 78]) {
        act(() => { renderer.update(render(time)); });
        svg().forEach((props, index) => expect(props).toBe(surfaces[index]));
        const moving = styles().find(style => style?.transform);
        expect(moving.left).toBe(-viewport.left);
        const translation = moving.transform[0].translateX;
        const expected = getBoundaryTotalLength(width) * (1 - time / 100);
        expect(reference - translation).toBeCloseTo(Math.round(expected * scale) / scale, 8);
      }
      act(() => { renderer.update(render(78, '#09f')); });
      expect(svg()[1]).not.toBe(surfaces[1]);
      expect(svg()[2]).not.toBe(surfaces[2]);
      for (const time of [95, 5]) {
        act(() => { renderer.update(render(time)); });
        expect(svg()).toHaveLength(2);
        expect(svg().at(-1).width).toBe(time === 5 ? 152 : width);
        const expected = getBoundaryTotalLength(width) * (1 - time / 100);
        expect(layers()[1].strokeDashoffset).toBe(Math.round(expected * scale) / scale);
      }
    } finally {
      act(() => { renderer?.unmount(); });
      density.mockRestore();
    }
  },
);

test('live position updates reuse native props and unsubscribe when the player covers the boundary', () => {
  const callbacks = new Set();
  const remove = jest.fn();
  const player = {
    currentStatus: { currentTime: 500, duration: 1000 },
    addListener: jest.fn((_name, callback) => {
      callbacks.add(callback);
      return { remove: () => { callbacks.delete(callback); remove(); } };
    }),
  };
  const emit = patch => {
    player.currentStatus = { ...player.currentStatus, ...patch };
    act(() => { for (const callback of callbacks) callback(player.currentStatus); });
  };
  let renderer;
  const onRender = jest.fn();
  act(() => {
    renderer = TestRenderer.create(
      <React.Profiler id="boundary" onRender={onRender}>
        <GlowTrackBoundary player={player} isVisible width={390} />
      </React.Profiler>,
    );
  });
  const first = renderer.root.findAllByType(Svg)[0].props;
  onRender.mockClear();
  for (let step = 1; step <= 10; step++) {
    emit({ currentTime: 500 + step / 1_000_000 });
  }
  expect(onRender).not.toHaveBeenCalled();
  expect(renderer.root.findAllByType(Svg)[0].props).toBe(first);
  emit({ currentTime: 0, duration: 200 });
  expect(renderer.root.findAllByType(Path).filter(node => node.props.strokeDashoffset !== undefined)).toHaveLength(0);
  act(() => { renderer.update(<GlowTrackBoundary player={player} isVisible={false} width={390} />); });
  expect(remove).toHaveBeenCalledTimes(1);
  const hidden = renderer.root.findAllByType(Svg)[0].props;
  emit({ currentTime: 80 });
  expect(renderer.root.findAllByType(Svg)[0].props).toBe(hidden);
  act(() => { renderer.update(<GlowTrackBoundary player={player} isVisible width={430} />); });
  expect(renderer.root.findAllByType(Svg)[0].props.width).toBe(430);
  expect(renderer.root.findAllByType(Path).some(node => node.props.strokeDashoffset > 0)).toBe(true);
  act(() => { renderer.unmount(); });
  expect(remove).toHaveBeenCalledTimes(2);
});

test('keeps both native filters until the masks load and restores them on an image error', () => {
  let tree;
  const panel = (time, color = '#FFF', width = 375) =>
    <GlowTrackBoundary width={width} currentTime={time} duration={100} accentColor={color} />;
  const images = () => tree.root.findAllByType(Image);
  const strokes = () => tree.root.findAllByType(Path).filter(node => node.props.strokeDashoffset != null);
  const blurs = () => strokes().filter(node => node.props.filter);
  const sheet = node => StyleSheet.flatten(node.props.style);
  try {
    act(() => { tree = TestRenderer.create(panel(10)); });
    const [base, delta] = images();
    expect(blurs()).toHaveLength(2);
    act(() => base.props.onLoad());
    expect(blurs()).toHaveLength(2);
    act(() => delta.props.onLoad());
    expect(blurs()).toHaveLength(0);
    expect(strokes().map(node => node.props.strokeWidth)).toEqual([2.4, 0.8]);
    for (const time of [12, 5, 18, 2, 24]) {
      act(() => { tree.update(panel(time, '#123456', 390)); });
      expect(images()[0]).toBe(base);
      expect(images()[1]).toBe(delta);
      expect(sheet(base).tintColor).toBe('#123456');
      expect(sheet(delta).tintColor).toBe('#123456');
      expect(blurs()).toHaveLength(0);
      const offset = PixelRatio.roundToNearestPixel(getBoundaryTotalLength(390) * (1 - time / 100));
      expect(strokes().every(node => node.props.strokeDashoffset === offset)).toBe(true);
    }
    act(() => delta.props.onError());
    expect(blurs()).toHaveLength(2);
    act(() => { tree.update(panel(0)); });
    expect(images()).toHaveLength(0);
    expect(strokes()).toHaveLength(0);
    act(() => { tree.update(panel(3, '#FFF', 240)); });
    expect(images()).toHaveLength(0);
    expect(blurs()).toHaveLength(2);
  } finally {
    act(() => tree?.unmount());
  }
});

test('uses stable corner masks, a fixed trailing seam, and exact SVG progress across seeks', () => {
  const density = jest.spyOn(PixelRatio, 'get').mockReturnValue(3);
  let tree;
  const width = 375;
  const duration = getBoundaryTotalLength(width);
  const panel = offset =>
    <GlowTrackBoundary width={width} currentTime={duration - offset} duration={duration} />;
  const images = () => tree.root.findAllByType(Image);
  const svg = () => tree.root.findAllByType(Svg).map(node => node.props);
  const paths = () => tree.root.findAllByType(Path).map(node => node.props);
  try {
    act(() => { tree = TestRenderer.create(panel(51)); });
    act(() => { for (const node of images()) node.props.onLoad(); });
    const reference = svg()[1];
    for (const offset of [51, 49, 17, 10, 0.333, 0, 40]) {
      act(() => { tree.update(panel(offset)); });
      const rounded = Math.round(offset * 3) / 3;
      expect(svg()[1]).toBe(reference);
      expect(svg().at(-1).viewBox).toBe('291 0 84 84');
      expect(paths().filter(path => path.filter).map(path => path.strokeDashoffset)).toEqual([52, 52]);
      expect(paths().slice(-2).map(path => path.strokeDashoffset)).toEqual([rounded, rounded]);
      const [base, delta] = images().map(node => StyleSheet.flatten(node.props.style));
      expect(base.width * base.transform[2].scale).toBe(1242);
      expect(base.height * base.transform[2].scale).toBe(840);
      const tile = style => (-style.transform[0].translateX - 1) / 138 +
        9 * (-style.transform[1].translateY - 1) / 70;
      const index = Math.floor((52 - rounded) / 3);
      expect(tile(base)).toBe(72 + 2 * index);
      expect(tile(delta)).toBe(tile(base) + 1);
      expect(delta.opacity).toBeCloseTo((52 - rounded - index * 3) / (index === 17 ? 1 : 3));
    }
    act(() => { tree.update(panel(duration - 1)); });
    expect(paths().some(path => path.filter)).toBe(false);
    expect(svg().at(-1).width).toBe(152);
    act(() => { tree.update(panel(52)); });
    expect(images()).toHaveLength(0);
    expect(paths().filter(path => path.filter)).toHaveLength(4);
  } finally {
    act(() => tree?.unmount());
    density.mockRestore();
  }
});

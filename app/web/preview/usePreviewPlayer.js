import { useCallback, useEffect, useRef, useState } from 'react';
import { all } from './catalog';
import { sketch } from './audio';

export function randomOrder(ids) {
  const result = [...ids];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function usePreviewPlayer(sourceFor = sketch) {
  const player = useRef(null);
  const connect = useCallback((node) => {
    player.current = node;
  }, []);
  const [source, setSource] = useState(null);
  const [queue, setQueue] = useState(all);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [volume, setVolume] = useState(0.65);
  const [speed, setSpeed] = useState(1);
  const [repeat, setRepeat] = useState(0);
  const [original, setOriginal] = useState(null);
  const [recent, setRecent] = useState(all);
  const [notice, setNotice] = useState(null);
  const loaded = useRef(null);
  const lastVolume = useRef(volume);
  const id = queue[index];
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    player.current.volume = volume;
    if (volume) lastVolume.current = volume;
  }, [volume]);
  useEffect(() => {
    player.current.preservesPitch = false;
    player.current.playbackRate = speed;
  }, [speed]);
  useEffect(() => {
    const audio = player.current;
    const update = () => setTime(audio.currentTime);
    const play = () => setPlaying(true);
    const pause = () => setPlaying(false);
    audio.ontimeupdate = update;
    audio.onplaying = play;
    audio.onpause = pause;
    return () => {
      audio.ontimeupdate = audio.onplaying = audio.onpause = null;
      audio.pause();
      if (audio.src) URL.revokeObjectURL(audio.src);
    };
  }, []);
  function load(target) {
    if (loaded.current === target) return;
    const initial = loaded.current === null;
    if (player.current.src) URL.revokeObjectURL(player.current.src);
    player.current.src = sourceFor(target);
    loaded.current = target;
    player.current.preservesPitch = false;
    player.current.playbackRate = initial ? speed : 1;
    if (!initial) setSpeed(1);
  }
  function play() {
    player.current.play().catch((e) => {
      if (e.name !== 'AbortError') setNotice({ text: 'Не удалось включить трек. Нажмите ещё раз.' });
    });
  }
  function start(ids, position = 0, keepOrder = false, origin = null) {
    if (!ids.length) return;
    const target = ids[position];
    setNotice(null);
    if (!keepOrder) {
      setOriginal(null);
      setSource(origin);
    }
    setQueue(ids);
    setIndex(position);
    setRecent((prev) => [target, ...prev.filter((n) => n !== target)]);
    load(target);
    setTime(0);
    player.current.currentTime = 0;
    play();
  }
  function toggle() {
    if (player.current.paused) {
      load(id);
      play();
    } else player.current.pause();
  }
  function seek(seconds) {
    load(id);
    player.current.currentTime = seconds;
    setTime(seconds);
  }
  function next(ended = false) {
    if (ended && repeat === 2) start(queue, index, true);
    else if (index < queue.length - 1) start(queue, index + 1, true);
    else if (repeat === 1) start(queue, 0, true);
    else {
      setSource(null);
      player.current.pause();
      seek(0);
      setNotice({ text: 'Очередь закончилась' });
    }
  }
  useEffect(() => {
    const audio = player.current;
    audio.onended = () => next(true);
    return () => {
      audio.onended = null;
    };
  });
  function previous() {
    if (player.current.currentTime > 3 || !index) seek(0);
    else start(queue, index - 1, true);
  }
  function edit(ids, message) {
    setOriginal(null);
    setQueue(ids);
    setNotice(
      message
        ? {
            text: message,
            undo: () => {
              setQueue(queue);
              setOriginal(original);
              setNotice(null);
            },
          }
        : null,
    );
  }
  function enqueue(target) {
    const ids = queue.slice();
    ids.splice(index + 1, 0, target);
    edit(ids, 'Трек сыграет следующим');
  }
  function move(from, to) {
    const ids = queue.slice();
    ids.splice(to, 0, ...ids.splice(from, 1));
    edit(ids);
  }
  function shuffle() {
    const remaining = queue.slice(index + 1);
    const pending = remaining.slice();
    const restored = original?.filter((n) => {
      const found = pending.indexOf(n);
      if (found < 0) return false;
      pending.splice(found, 1);
      return true;
    });
    let order = restored ? [...restored, ...pending] : randomOrder(remaining);
    if (!restored && order.every((n, i) => n === remaining[i])) order = order.reverse();
    setQueue([...queue.slice(0, index + 1), ...order]);
    setOriginal(original ? null : remaining);
    setNotice(null);
  }
  return {
    connect,
    audioRef: player,
    source,
    queue,
    id,
    index,
    start,
    toggle,
    playing,
    time,
    seek,
    previous,
    next,
    volume,
    setVolume,
    mute: () => setVolume(volume ? 0 : lastVolume.current),
    speed,
    setSpeed,
    repeat,
    cycle: () => setRepeat((repeat + 1) % 3),
    shuffled: !!original,
    shuffle,
    enqueue,
    move,
    remove: (i) =>
      edit(
        queue.filter((_, j) => j !== i),
        'Трек удалён из очереди',
      ),
    recent,
    notice,
    setNotice,
  };
}

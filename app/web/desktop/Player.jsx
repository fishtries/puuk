import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ChevronDown,
  ListMusic,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { duration } from '../preview/audio';
import { tracks } from '../preview/catalog';
import { clock } from './data';
import { TrackTarget, Cover, Icon, Like, Meta, More, Segments } from './ui';
import { Listening } from './Listening';
import './player.css';

const ease = { type: 'spring', stiffness: 380, damping: 38 };

function Seek({ p }) {
  const [hover, setHover] = useState(null);
  const length = duration(p.id);
  const fill = useRef(null);
  const { audioRef, playing } = p;
  // Paint only the glow at display speed. The label and accessible range
  // follow native timeupdate events shared with the rest of the interface.
  useEffect(() => {
    if (!playing) return;
    let frame;
    const sync = () => {
      if (!fill.current || !audioRef.current) return;
      fill.current.style.width = Math.min(100, (audioRef.current.currentTime / length) * 100) + '%';
      frame = requestAnimationFrame(sync);
    };
    sync();
    return () => cancelAnimationFrame(frame);
  }, [audioRef, playing, length]);
  return (
    <div className="timeline">
      <span className="track-base">
        <span ref={fill} style={{ width: (100 * p.time) / length + '%' }} />
      </span>
      <input
        type="range"
        aria-label="Позиция"
        min={0}
        max={length}
        step={0.01}
        value={p.time}
        aria-valuetext={clock(p.time) + ' из ' + clock(length)}
        onChange={(e) => p.seek(Number(e.target.value))}
        onPointerMove={(e) => {
          const { x, width } = e.currentTarget.getBoundingClientRect();
          setHover(Math.max(0, Math.min(1, (e.clientX - x) / width)));
        }}
        onPointerLeave={() => setHover(null)}
      />
      {hover !== null && (
        <span className="seek-time" style={{ left: 'clamp(30px,' + hover * 100 + '%,100% - 30px)' }}>
          {clock(length * hover)}
        </span>
      )}
    </div>
  );
}

function Song({ p, actions, full, onFull }) {
  const id = p.id;
  return (
    <TrackTarget className="now" id={id} actions={actions}>
      <button
        className="now-art"
        aria-label={full ? 'Свернуть обложку' : 'Открыть плеер · ' + tracks[id].title}
        onClick={onFull}
      >
        <motion.span className="playing-art" layoutId="playing-art" transition={ease}>
          <Cover id={id} />
        </motion.span>
      </button>
      <button className="now-title" onClick={onFull}>
        <Meta id={id} />
      </button>
      <div className="control-group" role="group" aria-label="Действия с треком">
        <Like id={id} actions={actions} />
        <More id={id} actions={actions} />
      </div>
    </TrackTarget>
  );
}

function Transport({ p }) {
  const { queue, index, repeat } = p;
  return (
    <div className="transport">
      <time>{clock(p.time)}</time>
      <div className="control-group" role="group" aria-label="Воспроизведение">
        <Icon
          icon={Shuffle}
          active={p.shuffled}
          label="Перемешать очередь"
          size={19}
          disabled={!p.shuffled && queue.length - index < 3}
          onClick={p.shuffle}
        />
        <Icon
          className="previous"
          icon={SkipBack}
          label="Предыдущий трек"
          filled
          size={23}
          onClick={p.previous}
        />
        <Icon
          className="play-main"
          icon={p.playing ? Pause : Play}
          label={p.playing ? 'Пауза' : 'Воспроизвести'}
          filled
          size={28}
          onClick={p.toggle}
        />
        <Icon
          icon={SkipForward}
          label="Следующий трек"
          filled
          size={23}
          disabled={index === queue.length - 1 && repeat !== 1}
          onClick={() => p.next()}
        />
        <Icon
          icon={repeat === 2 ? Repeat1 : Repeat}
          active={!!repeat}
          label={['Повтор выключен', 'Повтор всей очереди', 'Повтор трека'][repeat]}
          size={19}
          onClick={p.cycle}
        />
      </div>
      <Seek p={p} />
      <time>{clock(duration(p.id))}</time>
    </div>
  );
}

export function Player({ p, actions, full, onFull, mode, onPanel }) {
  return (
    <footer aria-label="Плеер">
      {!full && <Song {...{ p, actions, full, onFull }} />}
      {full && (
        <button className="shrink" onClick={onFull}>
          <ChevronDown size={20} />
          Свернуть
        </button>
      )}
      <Transport p={p} />
      <div className="tools">
        <div className="control-group" role="group" aria-label="Скорость, текст и очередь">
          <button
            className="speed icon"
            aria-label="Скорость воспроизведения"
            title="Скорость воспроизведения"
            aria-pressed={p.speed !== 1}
            onClick={() => actions.dialog({ type: 'speed' })}
          >
            {p.speed}×
          </button>
          <button
            className="icon lyrics-button"
            title="Текст песни"
            aria-label="Текст песни"
            aria-pressed={mode === 'lyrics'}
            onClick={() => onPanel('lyrics')}
          >
            Aa
          </button>
          <Icon
            icon={ListMusic}
            label="Очередь"
            size={22}
            active={mode === 'queue'}
            onClick={() => onPanel('queue')}
          />
        </div>
        <div className="volume">
          <Icon
            icon={!p.volume ? VolumeX : p.volume < 0.5 ? Volume1 : Volume2}
            label={p.volume ? 'Выключить звук' : 'Включить звук'}
            onClick={p.mute}
          />
          <input
            className="range"
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={p.volume}
            aria-label="Громкость"
            aria-valuetext={Math.round(p.volume * 100) + '%'}
            style={{ '--amount': p.volume * 100 + '%' }}
            onChange={(e) => p.setVolume(Number(e.target.value))}
          />
        </div>
        <Icon
          className="maximize"
          icon={full ? Minimize2 : Maximize2}
          label={full ? 'Свернуть плеер' : 'Развернуть плеер'}
          onClick={onFull}
          size={19}
        />
      </div>
    </footer>
  );
}

export function Stage({ p, actions, mode, onFull }) {
  return (
    <div className="stage" data-panel={!!mode}>
      <div className="ambient" data-playing={p.playing}>
        <AnimatePresence initial={false}>
          <motion.div
            key={p.id}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.65 }}
          >
            <Cover id={p.id} />
          </motion.div>
        </AnimatePresence>
      </div>
      <button className="stage-brand" aria-label="Вернуться в каталог" onClick={onFull}>
        puuk
      </button>
      <motion.div className="artwork" layout transition={ease}>
        <Song {...{ p, actions, onFull }} full />
      </motion.div>
    </div>
  );
}

const modes = [
  ['queue', 'Очередь'],
  ['lyrics', 'Текст'],
];
export function Panel({ p, actions, full, mode, onPanel, closeRef, onFull }) {
  return (
    <motion.aside
      className="panel"
      aria-label={mode === 'lyrics' ? 'Текст песни' : 'Очередь'}
      initial={{ opacity: 0, x: 30 }}
      animate={{ opacity: 1, x: 0 }}
      transition={ease}
    >
      <div className="heading">
        <Segments
          label="Режим плеера"
          options={modes}
          value={mode}
          change={(next) => next !== mode && onPanel(next)}
        />
        <Icon ref={closeRef} icon={X} label="Закрыть панель" onClick={() => onPanel(null)} />
      </div>
      {!full && (
        <button className="panel-song" onClick={onFull} aria-label="Развернуть обложку">
          <Cover id={p.id} />
          <Meta id={p.id} />
        </button>
      )}
      <Listening {...{ p, mode, full, actions }} />
    </motion.aside>
  );
}

export function SpeedControl({ p }) {
  return (
    <div className="speed-control">
      <output>{p.speed}×</output>
      <input
        type="range"
        className="range"
        aria-label="Скорость"
        min=".75"
        max="1.5"
        step=".01"
        value={p.speed}
        style={{ '--amount': ((p.speed - 0.75) / 0.75) * 100 + '%' }}
        onChange={(e) => p.setSpeed(Number(e.target.value))}
      />
      <Segments
        label="Скорость воспроизведения"
        options={[0.75, 1, 1.25, 1.5].map((v) => [v, v + '×'])}
        value={p.speed}
        change={p.setSpeed}
      />
      <p>Скорость меняет высоту звука. Следующий трек начнётся на 1×.</p>
    </div>
  );
}

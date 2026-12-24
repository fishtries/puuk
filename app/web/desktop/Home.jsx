import React, { useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play, RefreshCw } from 'lucide-react';
import { motion } from 'framer-motion';
import { Aurora } from '../preview/Aurora';
import { randomOrder } from '../preview/usePreviewPlayer';
import { archive, moods, mixes, personal, historyList } from './data';
import { Tile, Icon, TrackRow } from './ui';
import './home.css';

function Wave({ p, loading }) {
  const [mood, setMood] = useState(personal);
  const active = p.source === mood.key;
  const playing = active && p.playing;
  function start() {
    const order = randomOrder(mood.ids);
    if (order[0] === p.id) order.push(order.shift());
    p.start(order, 0, false, mood.key);
  }
  return (
    <>
      <div className="wave">
        <div className="wave-light" style={{ backgroundImage: 'url(' + mood.still + ')' }}>
          <Aurora name={mood.name} playing={p.playing} loading={loading} />
        </div>
        <button
          className="launch"
          onClick={active ? p.toggle : start}
          aria-label={(playing ? 'Пауза' : 'Слушать') + ' · ' + mood.name}
        >
          <span className="wave-title">your mix</span>
          <motion.span
            className="wave-caption"
            key={mood.key}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
          >
            {mood === personal ? 'на основе твоих вкусов' : 'микс · ' + mood.name.toLowerCase()}
          </motion.span>
          <span className="wave-play">
            {playing ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}
          </span>
        </button>
        {active && (
          <Icon label="Собрать новый микс" className="renew" size={17} icon={RefreshCw} onClick={start} />
        )}
      </div>
      <section className="moods">
        <div className="heading">
          <h2>выбери настроение</h2>
          {mood !== personal && (
            <button className="link" onClick={() => setMood(personal)}>
              сбросить
            </button>
          )}
        </div>
        <div className="mood-list" data-chosen={mood !== personal}>
          {moods.slice(0, 5).map((g) => (
            <button
              aria-pressed={mood === g}
              key={g.key}
              style={{ '--tint': g.color }}
              onClick={() => setMood(mood === g ? personal : g)}
            >
              <img src={g.portrait} draggable={false} alt="" />
              {g.label}
            </button>
          ))}
        </div>
      </section>
    </>
  );
}

function Shelf({ title, subtitle, action, children, className = '' }) {
  const ref = useRef(null);
  const [limits, setLimits] = useState({ start: true, end: false });
  useLayoutEffect(() => {
    const view = ref.current;
    const sync = () => {
      const start = view.scrollLeft < 2;
      const end = view.scrollWidth - view.clientWidth - view.scrollLeft < 2;
      setLimits((old) => (old.start === start && old.end === end ? old : { start, end }));
    };
    const observer = new ResizeObserver(sync);
    observer.observe(view);
    observer.observe(view.firstElementChild);
    sync();
    view.addEventListener('scroll', sync);
    return () => {
      observer.disconnect();
      view.removeEventListener('scroll', sync);
    };
  }, []);
  function step(dir) {
    const view = ref.current;
    const stride = view.firstElementChild.offsetWidth + parseFloat(getComputedStyle(view).columnGap);
    const cols = Math.round((view.clientWidth + 1) / stride);
    view.scrollBy({ left: dir * cols * stride });
  }
  return (
    <section className={'shelf ' + className}>
      <div className="heading">
        <div>
          <h2>{title}</h2>
          <p>{subtitle}</p>
        </div>
        <div className="arrows">
          {action}
          {!(limits.start && limits.end) && (
            <>
              <Icon
                icon={ChevronLeft}
                label={'Назад · ' + title}
                size={18}
                disabled={limits.start}
                onClick={() => step(-1)}
              />
              <Icon
                icon={ChevronRight}
                label={'Вперёд · ' + title}
                size={18}
                disabled={limits.end}
                onClick={() => step(1)}
              />
            </>
          )}
        </div>
      </div>
      <div className="rail" ref={ref}>
        {children}
      </div>
    </section>
  );
}

export function Home({ p, actions, loading, split }) {
  return (
    <div className="home" data-split={split}>
      <Wave p={p} loading={loading} />
      <div className="feed">
        <Shelf className="curated" title="подобрано для тебя" subtitle="собрано по твоему вкусу">
          {mixes.map((item) => (
            <Tile key={item.key} {...{ p, item, actions }} />
          ))}
        </Shelf>
        <Shelf className="pairs" title="из архива" subtitle="давно не включал">
          {archive.map((id, index) => (
            <TrackRow key={id} ids={archive} {...{ index, p, actions }} />
          ))}
        </Shelf>
        <Shelf
          className="pairs"
          title="недавно прослушанное"
          subtitle="включи ещё раз"
          action={
            <button className="link" onClick={() => actions.openPage(historyList)}>
              вся история
            </button>
          }
        >
          {p.recent.slice(0, 8).map((id, index) => (
            <TrackRow key={id} ids={p.recent} source="history" {...{ index, p, actions }} />
          ))}
        </Shelf>
      </div>
    </div>
  );
}

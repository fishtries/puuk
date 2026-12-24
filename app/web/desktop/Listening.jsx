import React, { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { CaptionsOff, GripVertical, ListMusic } from 'lucide-react';
import { lines, tracks } from '../preview/catalog';
import { duration } from '../preview/audio';
import { TrackRow } from './ui';
import './listening.css';

function Queue({ p, actions }) {
  const [drag, setDrag] = useState(null);
  const first = p.index + 1;
  const upcoming = p.queue.slice(first);
  // A queue edit during the drag invalidates its positions, even for duplicate tracks.
  const moving = drag?.queue === p.queue;

  function begin(event, from) {
    const row = event.currentTarget.parentElement;
    const box = row.getBoundingClientRect();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', tracks[p.queue[from]].title);
    event.dataTransfer.setDragImage(row, event.clientX - box.left, event.clientY - box.top);
    setDrag({ queue: p.queue, from, to: from });
  }

  function reorder(event, from) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    event.stopPropagation();
    const to = from + (event.key === 'ArrowUp' ? -1 : 1);
    if (to < first || to >= p.queue.length) return;
    p.move(from, to);
    const list = event.currentTarget.closest('ol');
    list.children[to - first].querySelector('.listening-grip').focus();
  }

  return (
    <>
      <h3 className="listening-title">
        далее <span>{upcoming.length}</span>
      </h3>
      {!upcoming.length ? (
        <div className="listening-empty">
          <ListMusic size={32} aria-hidden />
          <strong>В очереди пока пусто</strong>
          <span>Выберите «Играть следующим» в меню трека.</span>
        </div>
      ) : (
        <ol className="listening-queue" aria-label="Следующие треки">
          {upcoming.map((id, position) => {
            const index = first + position;
            const target = moving && drag.to === index && drag.from !== index;
            return (
              <li
                key={index}
                data-moving={moving && drag.from === index}
                data-insert={target ? (drag.from > index ? 'before' : 'after') : undefined}
                onDragOver={(event) => {
                  if (!moving) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  if (drag.to !== index) setDrag({ ...drag, to: index });
                }}
                onDrop={(event) => {
                  if (!moving) return;
                  event.preventDefault();
                  if (drag.from !== index) p.move(drag.from, index);
                  setDrag(null);
                }}
              >
                <button
                  className="listening-grip"
                  draggable={upcoming.length > 1}
                  aria-label={`Переместить «${tracks[id].title}», позиция ${position + 1}`}
                  aria-keyshortcuts="ArrowUp ArrowDown"
                  aria-haspopup="menu"
                  title="Перетащите трек или нажмите ↑ и ↓"
                  onDragStart={(e) => begin(e, index)}
                  onDragEnd={() => setDrag(null)}
                  onKeyDown={(e) => reorder(e, index)}
                  onClick={(e) => actions.openMenu({ id, anchor: e.currentTarget, queueIndex: index })}
                >
                  <GripVertical size={16} aria-hidden />
                </button>
                <TrackRow p={p} ids={p.queue} index={index} actions={actions} queued />
              </li>
            );
          })}
        </ol>
      )}
    </>
  );
}

const lineLength = duration(0) / lines.length;

function Lyrics({ p, full }) {
  const panel = useRef(null);
  const timer = useRef(null);
  const [browsing, setBrowsing] = useState(false);
  const active = Math.min(lines.length - 1, Math.floor((p.time + 0.001) / lineLength));

  useEffect(() => () => clearTimeout(timer.current), []);
  function browse() {
    setBrowsing(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setBrowsing(false), 3000);
  }

  const follow = useEffectEvent((behavior = 'auto') => {
    if (browsing) return;
    const view = panel.current;
    const line = view.children[active];
    // Keep the focal line just above center without scrolling the surrounding page.
    view.scrollTo({ top: line.offsetTop + line.offsetHeight / 2 - view.clientHeight * 0.4, behavior });
  });
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => follow('instant'));
    observer.observe(panel.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => follow(), [active, browsing, full]);

  return (
    <div
      ref={panel}
      className="listening-lyrics"
      data-full={full}
      data-browsing={browsing}
      onWheel={browse}
      onTouchMove={browse}
      onFocus={(e) => {
        if (e.target.matches(':focus-visible')) browse();
      }}
    >
      {lines.map((line, i) => (
        <button
          key={line}
          aria-current={i === active}
          onClick={() => {
            clearTimeout(timer.current);
            setBrowsing(false);
            p.seek(i * lineLength);
            if (!p.playing) p.toggle();
          }}
        >
          {line}
        </button>
      ))}
    </div>
  );
}

export function Listening({ p, mode, full, actions }) {
  const current = `${p.index}-${p.id}`;
  if (mode === 'queue') return <Queue key={current} p={p} actions={actions} />;
  if (p.id === 0) return <Lyrics key={current} p={p} full={full} />;
  return (
    <div className="listening-empty">
      <CaptionsOff size={32} aria-hidden />
      <strong>У этого трека нет текста</strong>
      <button
        onClick={() => {
          const index = p.queue.indexOf(0);
          if (index >= 0) p.start(p.queue, index, true);
          else p.start([0, ...p.queue.slice(p.index + 1)]);
        }}
      >
        Включить «{tracks[0].title}» с текстом
      </button>
    </div>
  );
}

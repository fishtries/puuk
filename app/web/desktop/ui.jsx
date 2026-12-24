import React, { useLayoutEffect, useRef } from 'react';
import { Ellipsis, Heart, ListStart, Music2, Pause, Play, X } from 'lucide-react';
import { motion } from 'framer-motion';
import { tracks } from '../preview/catalog';
import { duration } from '../preview/audio';

import { clock } from './data';
export function Icon({ icon: Glyph, label, active, filled, size = 20, className = '', ...rest }) {
  return (
    <button
      type="button"
      className={'icon ' + className}
      aria-label={label}
      title={label}
      aria-pressed={active}
      {...rest}
    >
      <Glyph aria-hidden size={size} fill={filled ? 'currentColor' : 'none'} />
    </button>
  );
}

export function Cover({ id, image }) {
  if (image) return <img src={image} alt="" className="cover" draggable={false} />;
  if (id == null)
    return (
      <span className="cover blank">
        <Music2 aria-hidden />
      </span>
    );
  return (
    <span
      aria-hidden
      className="cover sleeve"
      style={{ backgroundPosition: (id % 3) * 50 + '% ' + Math.floor(id / 3) * 50 + '%' }}
    />
  );
}

export function Meta({ id }) {
  const { title, artist } = tracks[id];
  return (
    <span className="meta">
      <b title={title}>{title}</b>
      <small title={artist}>{artist}</small>
    </span>
  );
}

export function Like({ id, actions }) {
  const active = actions.likes.includes(id);
  return (
    <Icon
      icon={Heart}
      className="like"
      label={(active ? 'Убрать из избранного' : 'В избранное') + ' · ' + tracks[id].title}
      size={19}
      active={active}
      filled={active}
      onClick={() => actions.toggleLike(id)}
    />
  );
}

export function More({ id, actions, queueIndex }) {
  return (
    <Icon
      icon={Ellipsis}
      label={'Действия · ' + tracks[id].title}
      className="more"
      size={21}
      aria-haspopup="menu"
      onClick={(e) => actions.openMenu({ id, anchor: e.currentTarget, queueIndex })}
    />
  );
}

export function TrackTarget({ id, actions, queueIndex, ...rest }) {
  function open(e, point) {
    e.preventDefault();
    const anchor = e.currentTarget.querySelector('.more');
    actions.openMenu({ id, anchor, queueIndex, ...point });
  }
  return (
    <div
      {...rest}
      onContextMenu={(e) => open(e, { x: e.clientX, y: e.clientY })}
      onKeyDown={(e) => {
        if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') open(e);
      }}
    />
  );
}

export function TrackRow({ ids, index, p, actions, queued = false, numbered = false, source, onSelect }) {
  const id = ids[index];
  const current = !queued && id === p.id;
  const playing = current && p.playing;
  const queueIndex = queued ? index : undefined;
  const { title, artist } = tracks[id];
  function select() {
    onSelect?.(id);
    if (current) p.toggle();
    else p.start(ids, index, queued, source);
  }
  return (
    <TrackTarget
      className={'track-row' + (queued ? ' queued' : '')}
      data-current={current}
      data-playing={playing}
      {...{ id, actions, queueIndex }}
    >
      <button
        className="track-main"
        aria-label={(playing ? 'Пауза' : 'Слушать') + ' · ' + title + ' · ' + artist}
        onClick={select}
      >
        <span className="art-button">
          {numbered ? <span className="number">{index + 1}</span> : <Cover id={id} />}
          {playing && (
            <span className="equalizer" aria-hidden>
              <i />
              <i />
              <i />
              <i />
            </span>
          )}
          <span className="play-overlay">
            {playing ? <Pause fill="currentColor" size={18} /> : <Play fill="currentColor" size={18} />}
          </span>
        </span>
        <Meta id={id} />
      </button>
      {queued ? (
        <Icon
          size={17}
          icon={X}
          label={'Удалить из очереди · ' + title}
          onClick={() => p.remove(index)}
        />
      ) : (
        <>
          <span className="row-extra">
            <time>{clock(duration(id))}</time>
            <Icon
              size={18}
              icon={ListStart}
              label={'Играть следующим · ' + title}
              onClick={() => p.enqueue(id)}
            />
          </span>
          <Like id={id} actions={actions} />
        </>
      )}
      <More id={id} actions={actions} queueIndex={queueIndex} />
    </TrackTarget>
  );
}

export function TrackList({ ids, ...rest }) {
  return (
    <div className="track-list">
      {ids.map((id, index) => (
        <TrackRow key={id} ids={ids} index={index} {...rest} />
      ))}
    </div>
  );
}

export function Tile({ item, p, actions }) {
  const { key, image, name, ids, type, artist, subtitle } = item;
  const active = p.source === key;
  const playing = active && p.playing;
  return (
    <div className="tile">
      <button className="tile-main" title={name} onClick={() => actions.openPage(item)}>
        <Cover id={ids[0]} image={image} />
        <span className="meta">
          <b>{name}</b>
          <small title={subtitle}>{subtitle || artist || type}</small>
        </span>
      </button>
      {ids.length > 0 && (
        <Icon
          label={(playing ? 'Пауза' : 'Слушать') + ' · ' + name}
          icon={playing ? Pause : Play}
          className="tile-play"
          size={16}
          filled
          onClick={() => (active ? p.toggle() : p.start(ids, 0, false, key))}
        />
      )}
    </div>
  );
}

export function Segments({ options, value, change, label }) {
  return (
    <div role="group" aria-label={label} className="segments">
      {options.map(([id, name]) => (
        <button key={id} aria-pressed={value === id} onClick={() => change(id)}>
          {name}
        </button>
      ))}
    </div>
  );
}

export function Dialog({ title, close, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => {
    ref.current.querySelector('input')?.focus();
  }, [title]);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <motion.section
        initial={{ scale: 0.97, opacity: 0.5 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ duration: 0.16 }}
      >
        <div className="heading">
          <h2>{title}</h2>
          <Icon icon={X} size={18} label="Закрыть" onClick={close} />
        </div>
        {children}
      </motion.section>
    </dialog>
  );
}

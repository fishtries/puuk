import React, { useEffectEvent, useLayoutEffect, useRef } from 'react';
import { ArrowDown, ArrowUp, Disc3, Heart, ListPlus, ListStart, Trash2, UserRound } from 'lucide-react';
import { tracks } from '../preview/catalog';
import './track-menu.css';

export function TrackMenu({ menu, close, p, liked, toggleLike, onPlaylist, onArtist, onAlbum }) {
  const ref = useRef(null);
  const { id, anchor, x, y, queueIndex: index } = menu ?? {};
  const queued = index != null;
  const stale = queued && (index <= p.index || p.queue[index] !== id);

  function dismiss() {
    anchor?.focus({ preventScroll: true });
    close();
  }
  const dismissFromEvent = useEffectEvent(dismiss);

  useLayoutEffect(() => {
    if (!menu) return;
    if (stale) {
      dismissFromEvent();
      return;
    }
    const node = ref.current;
    node.showPopover();
    const rect = anchor.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = node;
    const left = x ?? rect.right - width;
    const below = y ?? rect.bottom + 5;
    const above = (y ?? rect.top - 5) - height;
    const top = below + height > innerHeight - 8 && above >= 8 ? above : below;
    node.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + 'px';
    node.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + 'px';
    node.querySelector('button:enabled')?.focus({ preventScroll: true });

    const outside = (e) => {
      if (!node.contains(e.target) && !anchor.contains(e.target)) dismissFromEvent();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('resize', dismissFromEvent);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', dismissFromEvent);
      node.hidePopover();
    };
  }, [menu, stale, anchor, x, y]);

  function keydown(e) {
    e.stopPropagation();
    if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault();
      dismiss();
      return;
    }
    const options = Array.from(ref.current.querySelectorAll('button:enabled'));
    const current = options.indexOf(e.target);
    const next = {
      ArrowUp: (current + options.length - 1) % options.length,
      ArrowDown: (current + 1) % options.length,
      Home: 0,
      End: options.length - 1,
    }[e.key];
    if (next != null) {
      e.preventDefault();
      options[next].focus();
    }
  }

  if (!menu || stale) return null;
  const track = tracks[id];
  const first = index === p.index + 1;
  function action(Icon, label, run, disabled = false) {
    return (
      <button
        role="menuitem"
        type="button"
        tabIndex={-1}
        disabled={disabled}
        onClick={() => {
          dismiss();
          run(id);
        }}
      >
        <Icon size={18} aria-hidden fill={Icon === Heart && liked ? 'currentColor' : 'none'} />
        {label}
      </button>
    );
  }

  return (
    <div
      ref={ref}
      popover="manual"
      role="menu"
      aria-label={track.title}
      className="track-menu"
      onKeyDown={keydown}
    >
      <div className="track-menu-meta" aria-hidden>
        <b>{track.title}</b>
        <span>{track.artist}</span>
      </div>
      {action(
        ListStart,
        'Играть следующим',
        queued ? () => p.move(index, p.index + 1) : p.enqueue,
        first,
      )}
      {action(ListPlus, 'Добавить в плейлист', onPlaylist)}
      {action(Heart, liked ? 'Убрать из избранного' : 'В избранное', toggleLike)}
      <hr />
      {action(UserRound, 'Перейти к исполнителю', onArtist)}
      {action(Disc3, 'Перейти к альбому', onAlbum)}
      {queued && (
        <>
          <hr />
          {action(ArrowUp, 'Переместить выше', () => p.move(index, index - 1), first)}
          {action(
            ArrowDown,
            'Переместить ниже',
            () => p.move(index, index + 1),
            index === p.queue.length - 1,
          )}
          <div className="track-menu-delete">
            {action(Trash2, 'Удалить из очереди', () => p.remove(index))}
          </div>
        </>
      )}
    </div>
  );
}

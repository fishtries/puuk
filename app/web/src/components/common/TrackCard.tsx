import React, { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Disc3,
  Heart,
  ListMusic,
  ListStart,
  MoreHorizontal,
  Music,
  Music2,
  Pause,
  Play,
  Replace,
  Tag,
  User,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { fetchFavorites, getCoverUrl } from '../../api/tracks';
import type { Track } from '../../types/track';
import { SHARE_LINKS_ENABLED, entityShareId } from '../../utils/shareLinks';
import { useShareNavigationStore } from '../../store/useShareNavigationStore';
import { usePlayerStore } from '../../store/usePlayerStore';
import { useTagEditorStore } from '../../store/useTagEditorStore';
import { AuthorizedImage } from './AuthorizedImage';
import styles from './TrackCard.module.css';

import { CardContext, type TrackNavigation } from './trackContext';
export function TrackCardProvider({
  userId,
  addToPlaylist,
  onArtist,
  onAlbum,
  children,
}: TrackNavigation & {
  userId: number | string;
  addToPlaylist: (track: Track) => void;
  children: React.ReactNode;
}) {
  const { data } = useQuery({ queryKey: ['favorites', userId], queryFn: fetchFavorites, staleTime: 30000 });
  const value = useMemo(
    () => ({ favorites: data && new Set(data.map((track) => track.id)), addToPlaylist, onArtist, onAlbum }),
    [data, addToPlaylist, onArtist, onAlbum],
  );
  return <CardContext.Provider value={value}>{children}</CardContext.Provider>;
}

export interface TrackAction {
  label: string;
  run: () => void;
  disabled?: boolean;
  icon?: React.ReactNode;
}
interface Props {
  track: Track;
  onPlay: (track: Track) => void;
  number?: string | number;
  extraActions?: TrackAction[];
  subtitle?: string;
  selected?: boolean;
  showDuration?: boolean;
  swipe?: boolean;
}
export function TrackCard({
  track,
  onPlay,
  number,
  extraActions = [],
  subtitle,
  selected,
  showDuration,
  swipe = true,
}: Props) {
  const { favorites, addToPlaylist, onArtist, onAlbum } = useContext(CardContext);
  const current = usePlayerStore(
    (s) =>
      selected ??
      (s.currentTrack?.id === track.id &&
        (s.currentTrack.playlist_entry_id == null ||
          track.playlist_entry_id == null ||
          s.currentTrack.playlist_entry_id === track.playlist_entry_id)),
  );
  const playing = usePlayerStore((s) => current && s.status === 'playing');
  const liked = usePlayerStore(
    (s) =>
      favorites?.has(track.id) ??
      s.likesById[track.id] ??
      (s.currentTrack?.id === track.id ? s.currentTrack.is_liked : track.is_liked) ??
      false,
  );
  const menu = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<{ x?: number; y?: number } | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const pointer = useRef<{ id: number; x: number; y: number; dragged: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [offset, setOffset] = useState(0);
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const actionWidth = 56;
  const like = () => {
    void usePlayerStore.getState().toggleLike(track.id, liked, track);
  };
  const playlist = () => addToPlaylist?.(track);
  const next = () => {
    usePlayerStore.getState().enqueueNext(track);
    toast.success('Играть следующим · ' + track.title);
  };
  const quick = [
    {
      label: liked ? 'Убрать из избранного' : 'В избранное',
      caption: 'Избранное',
      run: like,
      icon: <Heart size={19} fill={liked ? 'currentColor' : 'none'} />,
    },
    ...(addToPlaylist
      ? [
          {
            label: 'Добавить в плейлист',
            caption: 'Плейлист',
            run: playlist,
            icon: <ListMusic size={19} />,
          },
        ]
      : []),
    { label: 'Играть следующим', caption: 'Далее', run: next, icon: <ListStart size={19} /> },
  ];
  const shareId = anchor && SHARE_LINKS_ENABLED ? entityShareId('track', track) : null;
  const menuActions: TrackAction[] = [
    ...quick.slice().reverse(),
    ...(shareId
      ? [
          {
            label: 'Открыть трек',
            icon: <Music size={18} />,
            run: () => useShareNavigationStore.getState().navigateToTarget({ type: 'track', id: shareId }),
          },
        ]
      : []),
    ...(onArtist && track.artist
      ? [{ label: 'Перейти к исполнителю', icon: <User size={18} />, run: () => onArtist(track) }]
      : []),
    ...(onAlbum && (track.album_id || track.album_share_id)
      ? [{ label: 'Перейти к альбому', icon: <Disc3 size={18} />, run: () => onAlbum(track) }]
      : []),
    {
      label: 'Редактировать теги ID3',
      icon: <Tag size={18} />,
      run: () => useTagEditorStore.getState().openTagEditor(track),
    },
    {
      label: 'Заменить трек',
      icon: <Replace size={18} />,
      run: () => useTagEditorStore.getState().openTagEditor(track, 'replace'),
    },
    ...extraActions,
  ];
  const full = quick.length * actionWidth;
  const cover = number == null ? getCoverUrl(track) : '';
  useLayoutEffect(() => {
    if (!anchor) return;
    const el = menu.current;
    const rect = more.current?.getBoundingClientRect();
    if (!el || !rect) return;
    el.showPopover();
    const below = anchor.y ?? rect.bottom + 4;
    const above = (anchor.y ?? rect.top - 4) - el.offsetHeight;
    el.style.left =
      Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, anchor.x ?? rect.right - el.offsetWidth)) + 'px';
    el.style.top =
      Math.max(
        8,
        Math.min(
          innerHeight - el.offsetHeight - 8,
          below + el.offsetHeight < innerHeight - 8 || above < 8 ? below : above,
        ),
      ) + 'px';
    el.querySelector('button')?.focus({ preventScroll: true });
    const dismiss = (e: Event) => {
      if (!el.contains(e.target as Node)) setAnchor(null);
    };
    document.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [anchor]);
  const play = () => {
    if (offset) setOffset(0);
    else if (current) usePlayerStore.getState().togglePlay();
    else onPlay(track);
  };
  return (
    <div className={styles.clip}>
      {swipe && (
        <div className={styles.tray} style={{ width: dragOffset ?? offset }}>
          {quick.map(({ label, caption, run, icon }, i) => (
            <button
              key={i}
              type="button"
              aria-label={label}
              title={label}
              inert={offset < (quick.length - i) * actionWidth}
              onClick={() => {
                setOffset(0);
                run();
              }}
            >
              {icon}
              <span>{caption}</span>
            </button>
          ))}
        </div>
      )}
      <div
        className={styles.row}
        onContextMenu={(e) => {
          e.preventDefault();
          setAnchor({ x: e.clientX, y: e.clientY });
        }}
        onKeyDown={(e) => {
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            e.preventDefault();
            setAnchor({});
          }
        }}
        data-current={current}
        data-playing={playing}
        style={{
          touchAction: swipe ? 'pan-y' : 'auto',
          transform: offset || dragOffset ? `translateX(-${dragOffset ?? offset}px)` : undefined,
        }}
        onPointerDown={(e) => {
          suppressClick.current = false;
          if (!swipe || e.pointerType === 'mouse' || !e.isPrimary) return;
          pointer.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dragged: false };
        }}
        onPointerMove={(e) => {
          const g = pointer.current;
          if (!g || g.id !== e.pointerId) return;
          const dx = g.x - e.clientX;
          if (!g.dragged) {
            if (Math.abs(e.clientY - g.y) > 10) {
              pointer.current = null;
              return;
            }
            if (Math.abs(dx) < 12) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            g.dragged = true;
          }
          setDragOffset(Math.max(0, Math.min(full, offset + dx)));
        }}
        onPointerCancel={() => {
          pointer.current = null;
          setDragOffset(null);
        }}
        onPointerUp={(e) => {
          const g = pointer.current;
          if (g?.dragged && g.id === e.pointerId) {
            const distance = offset + g.x - e.clientX;
            setOffset(distance < actionWidth * 0.45 ? 0 : distance < actionWidth * 1.65 ? actionWidth : full);
            suppressClick.current = true;
          }
          pointer.current = null;
          setDragOffset(null);
        }}
        onClickCapture={(e) => {
          if (suppressClick.current && e.detail !== 0) e.stopPropagation();
          suppressClick.current = false;
        }}
      >
        <button
          type="button"
          className={styles.body}
          aria-label={`${playing ? 'Пауза' : 'Слушать'} · ${track.title} · ${track.artist}`}
          aria-current={current || undefined}
          onClick={play}
        >
          <span className={styles.art} data-number={number != null}>
            {number ?? (
              <>
                <Music2 size={20} />
                {cover && <AuthorizedImage src={cover} alt="" draggable={false} loading="lazy" />}
              </>
            )}
            <span className={styles.playOverlay} aria-hidden>
              {playing ? <Pause size={19} fill="currentColor" /> : <Play size={19} fill="currentColor" />}
            </span>
          </span>
          <span className={styles.copy}>
            <span className={styles.title} title={track.title}>
              {track.title}
            </span>
            <span className={styles.artist} title={track.artist}>
              {subtitle ?? track.artist}
            </span>
          </span>
        </button>
        {showDuration && track.duration > 0 && (
          <span className={styles.duration}>
            {Math.floor(track.duration / 60)}:{String(Math.floor(track.duration % 60)).padStart(2, '0')}
          </span>
        )}
        <button
          type="button"
          className={styles.icon}
          aria-pressed={liked}
          title={quick[0].label}
          aria-label={quick[0].label}
          onClick={like}
        >
          {quick[0].icon}
        </button>
        <button
          type="button"
          className={styles.icon}
          ref={more}
          aria-label={`Действия · ${track.title}`}
          aria-haspopup="menu"
          aria-expanded={!!anchor}
          onClick={() => setAnchor(anchor ? null : {})}
        >
          <MoreHorizontal size={20} />
        </button>
      </div>
      {anchor && (
        <div
          ref={menu}
          popover="auto"
          role="menu"
          aria-label={track.title}
          onToggle={(e) => {
            if (e.newState === 'closed') setAnchor(null);
          }}
          className={styles.menu}
          onKeyDown={(e) => {
            if (e.key === 'Escape' || e.key === 'Tab') {
              e.preventDefault();
              setAnchor(null);
              more.current?.focus({ preventScroll: true });
              return;
            }
            const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const target = (
              {
                ArrowDown: (index + 1) % buttons.length,
                ArrowUp: (index + buttons.length - 1) % buttons.length,
                Home: 0,
                End: buttons.length - 1,
              } as Record<string, number>
            )[e.key];
            if (target != null) {
              e.preventDefault();
              buttons[target].focus();
            }
          }}
        >
          <div className={styles.summary}>
            <b>{track.title}</b>
            <span>{track.artist}</span>
          </div>
          {menuActions.map((action) => (
            <button
              type="button"
              role="menuitem"
              key={action.label}
              disabled={action.disabled}
              onClick={() => {
                setAnchor(null);
                more.current?.focus({ preventScroll: true });
                action.run();
              }}
            >
              {action.icon}
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

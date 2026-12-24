import { TrackCard, type TrackAction } from '../common/TrackCard';
import React, { useEffect, useRef, useState } from 'react';
import { Music2, Loader2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { usePlayerStore } from '../../store/usePlayerStore';
import { reorderPlaylistTracks } from '../../api/tracks';
import type { Track } from '../../types/track';
import { trackRowKey } from '../../utils/trackRowKey';
import { toast } from 'sonner';
import cdStyles from '../collection/CollectionDetail.module.css';
import styles from './SortableTracklist.module.css';

interface SortableTracklistProps {
  tracks: Track[];
  playlistId: string;
  getActions: (track: Track) => TrackAction[];
}

function idsSignature(tracks: Track[]): string {
  return tracks.map(trackRowKey).join('|');
}

function moveItem(list: Track[], from: number, to: number): Track[] {
  const next = [...list];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export const SortableTracklist: React.FC<SortableTracklistProps> = ({
  tracks,
  playlistId,
  getActions,
}) => {
  const queryClient = useQueryClient();
  const playTrack = usePlayerStore((state) => state.playTrack);

  const [ordered, setOrdered] = useState<Track[]>(tracks);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const orderedSignature = useRef<string>(idsSignature(tracks));

  // Re-sync local order whenever the source list changes (refetch, optimistic remove)
  useEffect(() => {
    setOrdered(tracks);
    orderedSignature.current = idsSignature(tracks);
  }, [tracks]);

  const play = (track: Track, index: number) => {
    void playTrack(track, ordered, 'collection', index, 'playlist-' + playlistId);
  };

  const commitOrder = async (next: Track[]) => {
    const signature = idsSignature(next);
    if (signature === orderedSignature.current) return;

    const previous = ordered;
    const entryIds = next.every((track) => track.playlist_entry_id != null)
      ? next.map((track) => track.playlist_entry_id!)
      : undefined;

    // Optimistic: apply the new order right away
    setOrdered(next);
    orderedSignature.current = signature;
    setIsSaving(true);

    try {
      await reorderPlaylistTracks(playlistId, next.map((t) => t.id), entryIds);
      toast.success('Порядок треков сохранён');
      void queryClient.invalidateQueries({ queryKey: ['playlist', playlistId] });
    } catch {
      setOrdered(previous);
      orderedSignature.current = idsSignature(previous);
      toast.error('Не удалось сохранить порядок');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDrop = (targetIndex: number) => {
    if (dragIndex === null || dragIndex === targetIndex || isSaving) {
      setDragIndex(null);
      setOverIndex(null);
      return;
    }
    const next = moveItem(ordered, dragIndex, targetIndex);
    setDragIndex(null);
    setOverIndex(null);
    void commitOrder(next);
  };

  const handleMoveRelative = (index: number, delta: -1 | 1) => {
    if (isSaving) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= ordered.length) return;
    void commitOrder(moveItem(ordered, index, targetIndex));
  };

  const canReorderNow = !isSaving && ordered.length > 1;

  return (
    <div className={styles.wrapper}>
      {ordered.length === 0 ? (
        <div className={cdStyles.tracklistState}>
          <Music2 size={18} />
          <span>В этом плейлисте пока нет треков</span>
        </div>
      ) : (
        <ol className={`${cdStyles.tracklist} ${isSaving ? styles.tracklistSaving : ''}`}>
          {ordered.map((track, index) => {
            const isDropTarget =
              canReorderNow && dragIndex !== null && overIndex === index && dragIndex !== index;
            const isDragging = dragIndex === index;

            return (
              <li
                key={trackRowKey(track)}
                className={[
                  isDropTarget ? styles.dropTarget : '',
                  isDragging ? styles.dragging : '',
                ].join(' ')}
                draggable={canReorderNow}
                onDragStart={(e) => {
                  if (!canReorderNow) {
                    e.preventDefault();
                    return;
                  }
                  setDragIndex(index);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', String(index));
                }}
                onDragOver={(e) => {
                  if (!canReorderNow || dragIndex === null) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (overIndex !== index) setOverIndex(index);
                }}
                onDragLeave={() => {
                  if (overIndex === index) setOverIndex(null);
                }}
                onDragEnd={() => {
                  setDragIndex(null);
                  setOverIndex(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDrop(index);
                }}
              >
                <TrackCard track={track} onPlay={() => play(track, index)} showDuration
                  extraActions={[...getActions(track),
                    { label: 'Переместить выше', disabled: !canReorderNow || index === 0, run: () => handleMoveRelative(index, -1) },
                    { label: 'Переместить ниже', disabled: !canReorderNow || index === ordered.length - 1, run: () => handleMoveRelative(index, 1) },
                  ]} />
              </li>
            );
          })}
        </ol>
      )}

      {isSaving && (
        <div className={styles.savingBadge} role="status">
          <Loader2 size={12} className={styles.savingSpinner} />
          <span>Сохраняем порядок…</span>
        </div>
      )}
    </div>
  );
};

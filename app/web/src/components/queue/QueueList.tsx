import { useRef, useState } from 'react';
import { GripVertical, ListMusic, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { TrackCard } from '../common/TrackCard';
import { usePlayerStore } from '../../store/usePlayerStore';
import styles from './QueueList.module.css';

function remove(index: number) {
  const player = usePlayerStore.getState();
  const track = player.queue[index];
  if (!track || index <= player.currentTrackIndex) return;
  player.removeFromQueue(index);
  const remaining = usePlayerStore.getState().queue;
  toast('Трек удалён из очереди', {
    action: {
      label: 'Отменить',
      onClick: () => {
        const state = usePlayerStore.getState();
        if (state.queue !== remaining || state.currentTrackIndex >= index) {
          toast.info('Очередь уже изменилась');
          return;
        }
        usePlayerStore.setState({ queue: player.queue });
      },
    },
  });
}

export function QueueList() {
  const queue = usePlayerStore((s) => s.queue);
  const current = usePlayerStore((s) => s.currentTrackIndex);
  const move = usePlayerStore((s) => s.moveQueueTrack);
  const loading = usePlayerStore((s) => s.isWaveLoading);
  const origin = useRef<{ from: number; queue: typeof queue } | null>(null);
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  function endDrag() {
    origin.current = null;
    setDrag(null);
  }
  const list = useRef<HTMLOListElement>(null);
  const upcoming = queue.slice(current + 1);

  if (!upcoming.length)
    return (
      <div className={styles.empty} role="status">
        <ListMusic size={32} />
        <b>{loading ? 'Подбираем музыку…' : 'В очереди пока пусто'}</b>
        {!loading && <p>Добавьте трек через меню «Ещё»</p>}
      </div>
    );

  return (
    <>
      <div className={styles.header}>
        <h2>
          Далее <span>{upcoming.length}</span>
        </h2>
        <ClearQueueButton />
      </div>
      <ol ref={list} className={styles.queue}>
        {upcoming.map((track, i) => {
          const index = current + 1 + i;
          const insert = drag?.over === index && drag.from !== index;
          return (
            <li
              key={index}
              data-moving={drag?.from === index}
              data-insert={insert ? (drag.from > index ? 'before' : 'after') : undefined}
              onDragOver={(e) => {
                if (origin.current?.queue !== queue) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (index !== drag?.over) setDrag({ from: origin.current.from, over: index });
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (origin.current?.queue === queue) move(origin.current.from, index);
                endDrag();
              }}
            >
              <button
                type="button"
                className={styles.grip}
                aria-label={'Переместить · ' + track.title}
                disabled={upcoming.length < 2}
                title="Перетащите или нажмите ↑ ↓"
                draggable={upcoming.length > 1}
                onPointerDown={(e) => {
                  if (e.button === 0) origin.current = { from: index, queue };
                }}
                onPointerUp={endDrag}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move';
                  const start = origin.current;
                  if (!start || start.queue !== queue) {
                    e.preventDefault();
                    return;
                  }
                  e.dataTransfer.setData('text/plain', queue[start.from].title);
                  setDrag({ from: start.from, over: start.from });
                }}
                onDragEnd={endDrag}
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                  e.preventDefault();
                  const delta = e.key === 'ArrowUp' ? -1 : 1;
                  move(index, index + delta);
                  requestAnimationFrame(() =>
                    list.current?.children[i + delta]?.querySelector('button')?.focus(),
                  );
                }}
              >
                <GripVertical size={16} />
              </button>
              <TrackCard
                key={track.id}
                track={track}
                selected={false}
                swipe={false}
                onPlay={() => void usePlayerStore.getState().playTrack(track, undefined, undefined, index)}
                extraActions={[
                  { label: 'Удалить из очереди', icon: <Trash2 size={17} />, run: () => remove(index) },
                ]}
              />
            </li>
          );
        })}
      </ol>
    </>
  );
}

export function ClearQueueButton() {
  const hasTracks = usePlayerStore((s) => s.queue.length > s.currentTrackIndex + 1);
  return hasTracks ? (
    <button
      type="button"
      className={styles.clear}
      title="Очистить очередь"
      onClick={() => usePlayerStore.getState().clearQueue()}
    >
      Очистить
    </button>
  ) : null;
}

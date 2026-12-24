import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Check, X } from 'lucide-react';
import { usePlayerStore } from '../../store/usePlayerStore';
import styles from './DesktopSettings.module.css';

import { accents, controls, type useDesktopSettings } from './useDesktopSettings';
export function Dialog({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      aria-label={title}
      className={styles.dialog}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <section>
        <div className={styles.title}>
          <h2>{title}</h2>
          <button type="button" title="Закрыть" aria-label="Закрыть" onClick={close}>
            <X size={20} />
          </button>
        </div>
        {children}
      </section>
    </dialog>
  );
}

const keys = [
  ['Пауза и воспроизведение', 'Пробел'],
  ['Перемотка на 5 секунд', '←  →'],
  ['Предыдущий и следующий трек', 'Shift + ←  →'],
  ['Громкость', '↓  ↑'],
  ['Выключить звук', 'M'],
  ['Поиск', '/'],
  ['Очередь', 'Q'],
  ['Текст песни', 'L'],
  ['Развернуть плеер', 'F'],
  ['Меню трека', 'Shift + F10'],
  ['Закрыть или вернуться', 'Esc'],
];
export function Shortcuts({ close }: { close: () => void }) {
  return (
    <Dialog title="Горячие клавиши" close={close}>
      {keys.map(([label, key]) => (
        <div className={styles.keyRow} key={key}>
          {label}
          <kbd>{key}</kbd>
        </div>
      ))}
    </Dialog>
  );
}

export function SpeedDialog({ close }: { close: () => void }) {
  const speed = usePlayerStore((s) => s.playbackRate);
  const setSpeed = usePlayerStore((s) => s.setPlaybackRate);
  return (
    <Dialog title="Скорость" close={close}>
      <div className={styles.speed}>
        <output>{speed}×</output>
        <input
          type="range"
          aria-label="Скорость"
          min={0.75}
          max={1.5}
          step={0.01}
          value={speed}
          onChange={(e) => setSpeed(e.currentTarget.valueAsNumber)}
        />
        <div className={styles.segments} role="group" aria-label="Скорость воспроизведения">
          {[0.75, 1, 1.25, 1.5].map((value) => (
            <button key={value} aria-pressed={value === speed} onClick={() => setSpeed(value)}>
              {value}×
            </button>
          ))}
        </div>
        <p>Скорость меняет высоту звука. Следующий трек начнётся на 1×.</p>
      </div>
    </Dialog>
  );
}

export function Appearance({
  settings,
  close,
}: {
  settings: ReturnType<typeof useDesktopSettings>;
  close: () => void;
}) {
  const { accent, setAccent, layout, setLayout, style, setStyle } = settings;
  return (
    <Dialog title="Оформление" close={close}>
      <h3>Главная</h3>
      <div className={styles.layouts}>
        {[false, true].map((side) => (
          <button
            type="button"
            key={String(side)}
            aria-pressed={side === layout}
            onClick={() => setLayout(side)}
          >
            <span className={side ? styles.split : styles.wide} aria-hidden>
              <span />
              <i />
              <i />
              <i />
            </span>
            {side ? 'Волна слева' : 'Волна сверху'}
          </button>
        ))}
      </div>
      <p className={styles.limit}>
        Волна слева появится, когда для главной будет доступно 940 пикселей по ширине.
      </p>
      <h3>Стиль плеера</h3>
      <div className={styles.segments} role="group" aria-label="Стиль плеера">
        {controls.map(([key, label]) => (
          <button key={key} aria-pressed={key === style} onClick={() => setStyle(key)}>
            {label}
          </button>
        ))}
      </div>
      <h3>Акцентный цвет</h3>
      <div className={styles.swatches}>
        {accents.map(([label, code]) => (
          <button
            key={code}
            aria-label={label}
            title={label}
            aria-pressed={code === accent}
            style={{ backgroundColor: code }}
            onClick={() => setAccent(code)}
          >
            {accent === code && <Check size={18} />}
          </button>
        ))}
      </div>
      <button className={styles.done} onClick={close}>
        Готово
      </button>
    </Dialog>
  );
}

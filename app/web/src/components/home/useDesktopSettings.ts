import { useState } from 'react';
export const accents = [
  ['Персиковый', '#ffdab9'],
  ['Розовый', '#ff93b5'],
  ['Сиреневый', '#bfabff'],
  ['Голубой', '#93c8ff'],
  ['Мятный', '#8ce8ce'],
  ['Белый', '#ffffff'],
] as const;
export const controls = [
  ['pills', 'Пилюли'],
  ['classic', 'Классический'],
] as const;

function useSetting<T extends string | boolean>(name: string, values: readonly T[]) {
  const key = 'puuk.desktop.' + name;
  const [value, setValue] = useState<T>(() => {
    try {
      const previous = JSON.parse(localStorage.getItem(key) ?? 'null');
      if (values.includes(previous)) return previous;
    } catch {
      /* Local settings can be unavailable in private windows. */
    }
    return values[0];
  });
  return [
    value,
    (next: T) => {
      setValue(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* Keep it for this tab. */
      }
    },
  ] as const;
}

export function useDesktopSettings() {
  const [accent, setAccent] = useSetting(
    'accent',
    accents.map(([, code]) => code),
  );
  const [layout, setLayout] = useSetting('split', [false, true]);
  const [style, setStyle] = useSetting(
    'controls',
    controls.map(([id]) => id),
  );
  return { accent, setAccent, layout, setLayout, style, setStyle };
}

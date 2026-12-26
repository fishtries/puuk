# Puuk Web — Agent Instructions

Веб-клиент Puuk: React 19 + TypeScript 6 + Vite 8 + CSS Modules. Используются Zustand, TanStack React Query, Framer Motion, Lucide Icons и Sonner.

## Проверки и запуск

Из `app/web/`:

```bash
npm run build   # tsc -b && vite build (проверка типов + сборка)
npm test        # node --test --experimental-strip-types 'src/**/__tests__/*.test.ts'
npm run lint    # oxlint
npm run dev     # Vite dev-сервер на :5173 (проксирует /api на VITE_API_URL или https://web.puuk.fun)
```

Автономные HTML-прототипы (работают без сервера, не входят в основную сборку `dist/`):

```bash
node preview/build.mjs  # собирает preview/dist/Puuk.html
npm run desktop         # собирает desktop/dist/Puuk.html
```

**Важно:** корневой `./deploy.sh` синхронизирует только `brain/` и `tg_music_bot/` — веб-клиент он не деплоит.

## Структура

- **`src/`** — рабочий веб-клиент (алиас `@/` → `src/`):
  - `App.tsx` — корневая компоновка и роутинг представлений;
  - `api/` — HTTP-клиент, auth, media-delivery, tracks, wave, recommendations, share;
  - `engine/` — `AudioEngine.ts` (прямой стриминг), `lrcParser.ts`;
  - `store/` — Zustand-сторы (`usePlayerStore`, `useAuthStore`, редакторы тегов/альбомов, очередь/поиск Волны);
  - `views/` и `components/` — экраны и переиспользуемые UI-компоненты;
  - `styles/` — глобальные стили и дизайн-токены (`variables.css`, `global.css`).
- **`preview/`** и **`desktop/`** — отдельные интерактивные прототипы с локальным синтезом демо-аудио.

## Дизайн, стили и UX

- Архитектура: [docs/WEB_CLIENT_ARCH.md](../../docs/WEB_CLIENT_ARCH.md).
- Общий дизайн и специфика веба: [docs/design/DESIGN.md](../../docs/design/DESIGN.md), [docs/design/web.md](../../docs/design/web.md).
- Для UI/UX-правок использовать скилл [puuk-design](../../.agents/skills/puuk-design/SKILL.md); для глубоких аудитов, полировки и скриншотов в реальном браузере (`shot`) — глобальный `impeccable`.
- Стилизация — **CSS Modules** и токены в `src/styles/variables.css` (Tailwind не используется). Только тёмная тема.
- Не ломать существующие обработчики, `AudioEngine` и сторы при чисто визуальных задачах.

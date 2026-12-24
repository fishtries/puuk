# Навыки для разработки Puuk

Активных локальных skills — **4**, подобраны под профиль проекта: персональный музыкальный плеер (FastAPI + Qdrant / aiogram / React / React Native Expo).

## Быстрый выбор по задаче

| Ситуация | Что загружать |
|---|---|
| Новый экран, правка стилей, жестов, плеера, доступности (web / iOS) | `puuk-design` + `docs/design/{DESIGN,ios,web}.md` |
| Глубокий UI-аудит, полировка, типографика, скриншот веба (`shot`) | `impeccable` (глобальный) |
| Стриминг, SFTP (`heavy_worker`), retry, таймауты, Qdrant, фоновые задачи | `release-it` |
| Проектирование контракта API, разбиение крупного модуля на границы | `a-philosophy-of-software-design` |
| Улучшение структуры существующего кода без смены поведения | `refactoring` |
| Обычный CRUD, роут FastAPI, хэндлер aiogram, мелкий багфикс | Скилл не нужен — читать локальный `AGENTS.md` и следовать стилю кода |

---

## Проектные навыки

### `puuk-design` (веб и iOS)
Единый навык дизайна, UX, доступности и craft для Puuk. Объединяет лучшие части `puuk-ui`, `puux-ux`, `anti-slop-ui` и `impeccable`:
- навигацию к [docs/design/DESIGN.md](../../docs/design/DESIGN.md), [ios.md](../../docs/design/ios.md) и [web.md](../../docs/design/web.md);
- UX-принципы музыкального плеера;
- политику visual-only и сценарии работы (новый экран, редизайн, полировка, аудит, фикс);
- обязательные пороги доступности WCAG 2.2 AA и craft floor;
- скрипты проверки контраста и diff в `.agents/skills/puuk-design/scripts/`.

**Когда:** проектирование, изменение оформления, компоновка плеера, жесты, анимации, тема под обложку, пустые/ошибочные состояния, аудит UI/UX и доступности.
**Не для:** чистого бэкенда, API или аудио-логики без изменений интерфейса.

Для глубоких плейбуков (`audit`, `critique`, `polish`, `harden`, `clarify`, `adapt`, `optimize`, `animate`, `typeset`, `layout`, `distill`, `shape`, `extract`) и скриншотов в браузере используется глобально установленный **`impeccable`** (`~/.gemini/config/skills/impeccable/SKILL.md`).

---

## Книжные навыки

Загружать явно при необходимости. Структура: `SKILL.md` → `{name}.mini.md` (рабочая версия) → `{name}.md` (полная) → `{name}.nano.md` (шпаргалка).

### `release-it`
**Когда:** SFTP-интеграция `heavy_worker`, стриминг, фоновые задачи, retry-логика, Qdrant-интеграция.
**Не для:** обычных CRUD-операций и локальных изменений.

### `refactoring`
**Когда:** изменение структуры кода с сохранением поведения, подготовка к новой функции через перестройку существующего кода.
**Не для:** новых функций (это не рефакторинг) и косметических правок стиля.

### `a-philosophy-of-software-design`
**Когда:** проектирование публичного API модуля, декомпозиция крупного компонента, выбор абстракции при росте сложности.
**Не для:** локальных правок, переименований, обычной реализации функций.

---

## Применение по компонентам проекта

### `brain/` (FastAPI + SQLite + Qdrant)
| Задача | Skill |
|---|---|
| Роуты, сервисы, репозитории | Общие знания модели, локальный стиль кода |
| SFTP, стриминг, фоновые задачи, retry | `release-it` |
| Рост сложности wave/search-логики, новые API | `a-philosophy-of-software-design` |
| Переработка существующего модуля | `refactoring` |

### `tg_music_bot/` (aiogram)
Только официальная документация aiogram — специфика фреймворка важнее абстрактных паттернов.

### `app/ios/puuk-ios/` (Expo SDK 58)
| Задача | Skill |
|---|---|
| Компоненты, стили, анимации, UX-сценарии, доступность | `puuk-design` |
| Глубокий аудит, полировка, типографика, адаптация | `impeccable` (глобальный) |
| Улучшение существующего компонента | `refactoring` |

### `app/web/` (React + TypeScript)
| Задача | Skill |
|---|---|
| Компоненты, стили, анимации, UX-сценарии, доступность | `puuk-design` |
| Глубокий аудит, полировка, визуальная проверка (`shot`) | `impeccable` (глобальный) |
| Улучшение существующего компонента | `refactoring` |

---

## Архив

`.agents/skills-archive/` — законсервированные и объединённые навыки (подробности в [README.md](../skills-archive/README.md)):

- **`design-merged/`** — `puuk-ui`, `puux-ux`, `anti-slop-ui` (объединены в `puuk-design`)
- **Книжные:** `clean-code`, `code-complete`, `clean-architecture`, `the-pragmatic-programmer`, `refactoring-guru`
- **`enterprise-patterns/`** — DDD (3 книги), PoEAA, DDIA
- **`design-agency/`** — `design`, `banner-design`, `slides`, `brand`
- **`audit-tools/`** — `better-interface`, `working-effectively-with-legacy-code`
- **`ux-source/`** — `ui-ux-pro-max`, `puuk-ux-lite`
- **`ui-source-material/`** — `ui-styling`, `design-system`, `anti-ui-slop`, `improve-animations`

Навык `claudemy` удалён.

Вернуть архивный skill — скопировать его папку обратно в `.agents/skills/`.

---

## Когда skills НЕ нужны

- Специфика фреймворков (FastAPI decorators, aiogram filters, Expo API) — официальная документация.
- Простые задачи и копирование существующих паттернов проекта — следуй локальному стилю.
- Инфраструктура (SSH, rsync, systemd) и алгоритмы Qdrant — domain-specific знания.

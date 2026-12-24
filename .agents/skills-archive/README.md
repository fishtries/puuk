# Skills Archive

Законсервированные и объединённые навыки. Не загружаются автоматически — при необходимости скопируйте обратно в `.agents/skills/`.

Последнее обновление: 2026-12-23 (`puuk-ui`, `puux-ux` и `anti-slop-ui` объединены в `.agents/skills/puuk-design/`; `claudemy` удалён).

## design-merged/

Прежние активные UI/UX-скиллы, объединённые в единый `.agents/skills/puuk-design/`:

- `puuk-ui/` — короткий навигатор к `docs/design/`
- `puux-ux/` — 9 общих UX-принципов для веба и iOS
- `anti-slop-ui/` — полная версия anti-slop руководства (ссылки, тесты и фикстуры; скрипты `contrast.py` и `diff_guard.py` перенесены в `puuk-design/scripts/`)

## enterprise-patterns/

Корпоративные архитектурные паттерны. Puuk — персональный музыкальный плеер
(SQLite + Qdrant, монолитный FastAPI), enterprise-масштабирование не планируется.

- `domain-driven-design/` — DDD (Evans)
- `domain-driven-design-distilled/` — краткий DDD (Vernon)
- `implementing-domain-driven-design/` — практический DDD (Vernon)
- `patterns-of-enterprise-application-architecture/` — PoEAA (Fowler)
- `designing-data-intensive-applications/` — DDIA (Kleppmann)

Вернуть, если: появятся сложные доменные модели (лицензирование, каталогизация с правилами) или распределенное хранение.

## design-agency/

Инструменты дизайн-студии.

- `design/` — агрегатор: logo (55 стилей), CIP (50 deliverables), иконки (SVG)
- `banner-design/` — баннеры для соцсетей/ads/print
- `slides/` — HTML-презентации с Chart.js
- `brand/` — брендинг, tone of voice

Вернуть, если: нужен логотип Puuk, питч-дек, промо-материалы для релиза.

## audit-tools/

- `better-interface/` — комплексный аудит интерфейса (1307 строк, 5 доменов).
  Избыточен для итеративной разработки MVP; при необходимости глубокого аудита используйте глобальный `impeccable`.
- `working-effectively-with-legacy-code/` — работа с легаси. Для безопасных улучшений обычно достаточно `refactoring/`.

## ux-source/

- `ui-ux-pro-max/` — полный оригинал UI/UX-справочника (3.7 MB dataset).
- `puuk-ux-lite/` — прежний сокращённый BM25-справочник: данные и поисковые скрипты сохранены как исходный материал. В активных skills заменён на `puuk-design`. Рекомендации справочника не являются принятыми решениями Puuk; в нём есть GSAP, Next.js и другие примеры вне текущего стека.

Для явного обращения к архивному поиску:

```bash
python3 .agents/skills-archive/ux-source/puuk-ux-lite/scripts/search.py "query" --domain ux -n 1
```

## ui-source-material/

Исторические исходники, из которых собирались правила UI:

- `ui-styling/` — паттерны shadcn/Tailwind (в проекте CSS Modules)
- `design-system/` — трехслойная архитектура токенов (для Puuk токены зафиксированы в `app/web/src/styles/variables.css`)
- `anti-ui-slop/` — исходные принципы анти-слопа
- `improve-animations/` — материалы по аудиту анимаций (Emil Kowalski)

Актуальные дизайн-решения и правила платформы живут в `docs/design/` (`DESIGN.md`, `ios.md`, `web.md`), а рабочие правила и проверки — в `.agents/skills/puuk-design/`.

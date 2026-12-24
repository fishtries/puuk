# Документация Puuk

Только актуальные спецификации, контракты и инструкции. Исторические отчёты и планы оркестраций удалены.

## Эксплуатация и инфраструктура
- [DEPLOYMENT.md](DEPLOYMENT.md) — серверы, внешний nginx, `puuk-origin-tunnel`, systemd-службы, деплой, логи и Яндекс Музыка.
- [cdn/CDN_RUNBOOK.md](cdn/CDN_RUNBOOK.md) — эксплуатация CDN и медиа-доставки.
- [cdn/CONTRACT.md](cdn/CONTRACT.md) — контракт CDN и share links.
- [cdn/DECISIONS.md](cdn/DECISIONS.md) — принятые решения по CDN.
- [cdn/infra/](cdn/infra/) — шаблоны конфигурации nginx и окружения.

## Дизайн и клиенты
- [design/DESIGN.md](design/DESIGN.md) — общие дизайн- и продуктовые решения (веб и iOS).
- [design/ios.md](design/ios.md) — реализация и особенности iOS.
- [design/web.md](design/web.md) — реализация и особенности веба.
- [design/genre-wave-animation.md](design/genre-wave-animation.md) — анимация жанровой волны.
- [WEB_CLIENT_ARCH.md](WEB_CLIENT_ARCH.md) — архитектура веб-клиента (`app/web/`).
- [IOS_SECURITY_AUDIT_2026-12-12.md](IOS_SECURITY_AUDIT_2026-12-12.md) — аудит безопасности iOS и [зависимости](IOS_SECURITY_DEPENDENCIES_2026-12-12.csv).

## Контракты и фичи
- [STREAM_RECOVERY_CONTRACT.md](STREAM_RECOVERY_CONTRACT.md) — восстановление стриминга (SQLite-first).
- [GENRE_MIXES_CONTRACT.md](GENRE_MIXES_CONTRACT.md) — жанровые миксы v1.
- [MULTI_ARTIST_CONTRACT.md](MULTI_ARTIST_CONTRACT.md) — несколько артистов у трека и альбома.
- [ARTISTS_SECTION_CONTRACT.md](ARTISTS_SECTION_CONTRACT.md) — раздел артистов.
- [WAVE_STARTS.md](WAVE_STARTS.md) — проверка подбора первого трека «Моей волны».
- [WORD_LYRICS.md](WORD_LYRICS.md) — проверенные пословные тексты (Contract v1).
- [plans/telegram-bot.md](plans/telegram-bot.md) — сценарии импорта и повторной проверки из Telegram-бота.

## Проверка актуальности

После правок в `docs/`, `AGENTS.md` или `.agents/skills/` проверить ссылки, карты кода и индекс скиллов:

```bash
python3 scripts/check_docs.py
```

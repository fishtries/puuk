# Puuk iOS — Agent Instructions

## Expo HAS CHANGED

Read the exact versioned docs at https://docs.expo.dev/versions/v58.0.0/ before writing any code.

Стек: нативный клиент **только под iOS** на React Native `0.88` + Expo SDK 58 (`expo ~58.0.19`, `expo-audio ~58.0.10`, `react-native-reanimated 4.7.1`, `react-native-gesture-handler ~3.3.0`). Expo Web удалён — веб-клиент находится в `app/web/`.

## Проверки

Из `app/ios/puuk-ios/`:

```bash
npm test              # Jest (**/__tests__/**/*.test.js)
npm run lint          # ESLint
npm run format:check  # Prettier
```

В `tests/` лежат отдельные наборы для нативного Swift-рендеринга текстов (`tests/lyrics/`), hold-menu и offline; для C DSP ревербератора есть тесты в `modules/puuk-equalizer/tests/`.

## Нативные модули и `postinstall`-патчи (важно)

- **`postinstall` применяет 4 патча к `node_modules/`:**
  - `scripts/patch-expo-audio.js` — жёстко привязан к `expo-audio@58.0.10` (включая избранное на экране блокировки через `MPRemoteCommandCenter.likeCommand`, см. [docs/design/ios.md](../../../docs/design/ios.md#избранное-на-экране-блокировки));
  - `scripts/patch-react-native-menu.js`;
  - `scripts/patch-expo-symbols.js`;
  - `scripts/patch-segmented-control.js`.
  При изменении патчей или обновлении этих пакетов обязательно гонять тесты `utils/__tests__/patch*.test.js`.
- **Локальные Expo-модули в `modules/`:** `puuk-aurora`, `puuk-background-downloads`, `puuk-equalizer`, `puuk-lyrics`.
- **Пересборка binary:** изменения в `modules/`, `ios/` или нативных зависимостях не подхватываются перезапуском Metro — нужна пересборка (`npx pod-install && npx expo run:ios` на Mac).

## Структура

- **`App.js`**, **`navigation/`** — корневая композиция и навигация (`@react-navigation`).
- **`features/`** — доменные экраны (`catalog`, `library`, `search`, `albums`, `artists`, `playlists`, `downloads`, `equalizer`, `auth`).
- **`components/`** — общие и плеерные компоненты (включая `fullplayer/`).
- **`hooks/`** — контроллер плеера (`usePlayerController`), статусы воспроизведения, жесты.
- **`offline/`** — офлайн-база, кэш, планировщик загрузок, outbox, офлайн-Волна.
- **`shared/`** — `api`, `components`, `media`, `storage`, `sync`, `diagnostics`, `domain`, `localization`.
- **`utils/`** — координатор воспроизведения, предзагрузка и вспомогательные модули.

## Тестирование на iOS-устройствах

- **Виртуальный iPhone (`vphone`, iOS 26):** доступен локально через MCP `vphone` (`vphone_status`, `vphone_screenshot`, `vphone_ui_tree`, `vphone_tap_element`, `vphone_swipe`, `vphone_app_launch`, `vphone_install_ipa`, `vphone_logs`). Работает в том числе вне дома.
  - Запуск (если `vphone_status` показал `stopped`): `cd /home/fish/projects/vphone-linux && SMP=6 ./setup/start-vm.sh`. Остановка после тестов: `./setup/start-vm.sh --stop`.
  - В скрипты `start-vm.sh` и `run-vphone.sh` встроена жёсткая защита от OOM (`MemAvailable >= MEM + 4G` и `/dev/shm >= MEM + 1G`, т.к. на хосте 0 swap). Если старт отклонён по памяти — **не обходить через `FORCE_MEM=1`**, а сообщить владельцу.
- **Физический тестовый iPhone по Wi-Fi (`192.168.1.112`):** доступен, когда владелец в домашней сети. WebDriverAgent поднимается локальной командой `puuk-wda-wifi [--minutes 15]` (Wi-Fi RSD-туннель → WDA на `http://127.0.0.1:18100`, MJPEG на `19100`, аккуратно останавливает WDA при выходе). Если владелец не дома — устройство недоступно, не считать это поломкой.

## Дизайн и UX

- Перед UI/UX-изменениями читать [puuk-design](../../../.agents/skills/puuk-design/SKILL.md), [docs/design/DESIGN.md](../../../docs/design/DESIGN.md) и [docs/design/ios.md](../../../docs/design/ios.md).
- Не переносить параметры пружин/кривых из SwiftUI в Reanimated без проверки соответствия.
- Для визуальных проверок использовать `vphone` (всегда локально) или физический iPhone по `puuk-wda-wifi` (дома). В отчёте честно указывать, на каком именно устройстве (или только в Jest) выполнена проверка.

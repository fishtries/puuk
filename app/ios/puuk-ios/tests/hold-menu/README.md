# Жесты системного MenuView

Тестовый экран использует тот же `PuukTrackContextMenu` и тот же предпросмотр, что и строка трека в Puuk. Команды показывает UIKit. XCUITest проверяет выбор команды одним удержанием при движении вверх и вниз, строку без ссылки и перенос одним удержанием в текстовое поле. Счётчик открытий позволяет проверить, что меню появилось до отпускания.

На Mac с Xcode, XcodeGen и установленным симулятором iPhone выполните из этой папки

```sh
xcodegen generate
device=$(xcrun simctl list devices available -j | python3 -c 'import json,sys; print(next(d["udid"] for group in json.load(sys.stdin)["devices"].values() for d in group if d["name"].startswith("iPhone")))')
xcodebuild test -project HoldMenu.xcodeproj -scheme MenuGestureTests \
  -destination "platform=iOS Simulator,id=$device" -parallel-testing-enabled NO
```

Для проверки момента открытия запишите удержание строки на видео. До начала появления команд видна исходная строка без карточки и её тени. В первых кадрах открытия меню карточка и команды проявляются вместе. При отмене перетаскивания дождитесь начала возврата и снова зажмите строку. Карточка должна появиться вместе с новым меню.

Отдельный тест повторяет смену направления из видео. Одно касание идёт от строки к «Artist», возвращается к «Share» и отпускается на «Edit». После отмены перетаскивания тест сразу повторяет выбор и сверяет счётчики открытия и закрытия. Для него нужен локальный Appium с драйвером XCUITest на порту 4723. Передайте путь к собранному тестовому приложению и UDID симулятора.

```sh
node reverse-gesture.mjs /path/to/MenuFixture.app "$device"
```

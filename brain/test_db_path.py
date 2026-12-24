"""Изоляция тестовой БД: временный путь вместо рабочего puuk.db.

Импортируется первым в тестовых модулях ДО импорта db/config —
переназначает PUUK_DB_PATH, чтобы прогоны тестов не оставляли мусор
в рабочей базе (см. backlog: 67 тестовых записей накопилось в puuk.db).

Первый импорт в процессе фиксирует путь; остальные тестовые модули
разделяют ту же временную БД (unittest discover выполняется одним процессом).
"""
import atexit
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(__file__))

# Дочерние процессы наследуют путь. Каталог удаляет только создавший его процесс.
if "PUUK_TESTS_TMP" not in os.environ:
    _test_dir = tempfile.TemporaryDirectory(prefix="puuk_tests_")
    atexit.register(_test_dir.cleanup)
    os.environ["PUUK_TESTS_TMP"] = _test_dir.name
os.environ.setdefault("PUUK_DB_PATH", os.path.join(os.environ["PUUK_TESTS_TMP"], "test_puuk.db"))
# Детерминированный пароль админа в изолированной тестовой БД (тесты логинятся как admin/admin)
os.environ.setdefault("PUUK_ADMIN_PASSWORD", "admin")
# Тесты не должны писать в рабочий Qdrant (он доступен с машины разработчика).
# Интеграционные точки доставки очереди отключены; тесты сервиса инжектят fake-клиент.
os.environ.setdefault("EMBEDDING_QUEUE_ENABLED", "false")
os.environ.setdefault("EMBEDDING_RECONCILE_ENABLED", "false")
# В тестах запрещаем фоновое чтение громкости и жанров из рабочего Qdrant.
os.environ.setdefault("LOUDNESS_SYNC_ENABLED", "false")
os.environ.setdefault("GENRE_SYNC_ENABLED", "false")
os.environ.setdefault("WAVE_GROUP_STARTS_ENABLED", "false")

if 'config' in sys.modules:
    print("!!! CONFIG ALREADY LOADED at test_db_path import:", file=sys.stderr)
    import traceback
    for fr in traceback.extract_stack():
        if fr.filename.startswith('<frozen'):
            continue
        print(f"  {fr.filename}:{fr.lineno} in {fr.name}", file=sys.stderr)

# И клиент рекомендаций при импорте API, и фоновые задачи получают локальный Qdrant.
import config

config.QDRANT_CONNECTION = {"location": ":memory:"}

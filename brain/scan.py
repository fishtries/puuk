import argparse
from dataclasses import dataclass
from itertools import islice
import logging
import os
import time
from pathlib import Path

import librosa
from qdrant_client import QdrantClient
from qdrant_client.models import Distance, VectorParams, PointStruct

from config import QDRANT_CONNECTION, QDRANT_URL
from repositories.delivery import fingerprint
from services.library_service import iter_music_files

# Настройка логирования
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s [%(levelname)s] %(message)s',
    handlers=[logging.StreamHandler()]
)
logger = logging.getLogger(__name__)

MUSIC_DIR = os.getenv("MUSIC_DIR", "/mnt/data/projects/puuk/music")
COLLECTION_NAME = "tracks"
VECTOR_SIZE = 400
SCAN_PAGE_SIZE = 250


def _close_client(client):
    close = getattr(client, "close", None)
    if callable(close):
        try:
            close()
        except Exception as exc:
            logger.warning("Не удалось закрыть Qdrant-клиент: %s", exc)


def init_qdrant(reset: bool = False) -> QdrantClient:
    logger.info(f"Подключение к Qdrant по адресу {QDRANT_URL}...")
    client = QdrantClient(**QDRANT_CONNECTION)

    try:
        if reset and client.collection_exists(collection_name=COLLECTION_NAME):
            logger.warning(f"Флаг --reset передан! Удаляем коллекцию '{COLLECTION_NAME}'...")
            client.delete_collection(collection_name=COLLECTION_NAME)
            logger.info("Старая коллекция удалена.")

        if not client.collection_exists(collection_name=COLLECTION_NAME):
            logger.info(f"Создание коллекции '{COLLECTION_NAME}'...")
            client.create_collection(
                collection_name=COLLECTION_NAME,
                vectors_config=VectorParams(size=VECTOR_SIZE, distance=Distance.COSINE),
            )
            logger.info(f"Коллекция '{COLLECTION_NAME}' успешно создана.")
        else:
            logger.info(f"Коллекция '{COLLECTION_NAME}' уже существует.")
    except BaseException:
        _close_client(client)
        raise
    return client


def scan_directory(music_dir: str):
    base_path = Path(music_dir)
    if not base_path.exists() or not base_path.is_dir():
        logger.error(f"Директория с музыкой не найдена: {music_dir}")
        return

    logger.info(f"Начинаем сканирование директории: {music_dir}")

    yield from iter_music_files(base_path)


def process_audio_file(file_path: Path, base_path: Path) -> dict:
    try:
        # Загружаем аудиофайл
        y, sr = librosa.load(file_path, sr=None)

        # Вычисление темпа (BPM)
        tempo, _ = librosa.beat.beat_track(y=y, sr=sr)

        # Извлекаем скалярное значение
        if hasattr(tempo, "item"):
            bpm = tempo.item()
        else:
            bpm = float(tempo)

        bpm_rounded = round(bpm, 2)
        rel_path = str(file_path.relative_to(base_path))
        stat = file_path.stat()

        return {
            "file_path": rel_path,
            "bpm": bpm_rounded,
            "needs_embedding": True,
            "file_size": stat.st_size,
            "file_mtime_ns": stat.st_mtime_ns,
            "loudness_status": "pending",
            "loudness_lufs": None,
            "true_peak_db": None,
            "normalization_gain_db": None,
            "loudness_analysis_version": "r128-v1",
            "loudness_error": None,
            "loudness_retry_count": 0,
        }
    except Exception as e:
        logger.error(f"Ошибка при обработке файла {file_path.name}: {e}")
        return None


def resync_loudness_from_qdrant(client: QdrantClient) -> int:
    """Переносит готовые loudness-результаты из общего Qdrant в локальную SQLite.

    Тонкая обёртка над серверным сервисом
    ``services.loudness_sync_service.sync_loudness_from_qdrant``, чтобы у ручного
    CLI и автоматической периодической доставки был один проверяемый код:
    валидация метрик, сверка идентичности файла (size/mtime с учётом
    секундного разрешения SFTP) и идемпотентность.
    """
    from services.loudness_sync_service import sync_loudness_from_qdrant

    counters = sync_loudness_from_qdrant(client)
    logger.info(f"Loudness перенесено для {counters['synced']} треков.")
    return counters["synced"]


def _index_scanned_file(file_path, rel_path=None, track_id=None):
    """Commit canonical identity before any queue/Qdrant publication."""
    from services.media_locations import ingest_music_file
    return ingest_music_file(str(file_path), source="import")


@dataclass(frozen=True)
class _ScannedFile:
    path: Path
    track_id: str
    point_id: str | int
    relative: str
    stat: os.stat_result

    def matches(self, payload):
        return (payload.get("file_size") == self.stat.st_size
                and payload.get("file_mtime_ns") == self.stat.st_mtime_ns)

    def still_on_disk(self, base_path):
        # A later file in this page or a BPM calculation can take time.
        # Do not publish a different file or a symlink retargeted outside the root.
        return (self.path.resolve() == base_path / self.relative
                and fingerprint(self.path.stat()) == fingerprint(self.stat))


def _indexed_files(base_path):
    from services.embedding_queue_service import coerce_point_id
    for path in scan_directory(str(base_path)):
        try:
            stat = path.stat()
            indexed = _index_scanned_file(path)
            if indexed is None:
                continue
            point_id = coerce_point_id(indexed["id"])
            if point_id is not None:
                yield _ScannedFile(base_path / indexed["file_path"], indexed["id"], point_id,
                                   indexed["file_path"], stat)
        except Exception as exc:
            logger.warning("SQLite ingest failed for %s: %s", path.name, exc)


def _changed_point(client, item, previous):
    latest = client.retrieve(collection_name=COLLECTION_NAME, ids=[item.point_id],
                             with_payload=True, with_vectors=True)
    if len(latest) != 1 or latest[0].id != item.point_id:
        return None
    payload = latest[0].payload or {}
    if any(payload.get(key) != previous.get(key) for key in ("file_size", "file_mtime_ns")):
        return None
    return latest[0]


def _publish_file(client, item, base_path, previous):
    """Recheck only gaps and changed points before publishing effective credits."""
    import db

    if previous is not None and item.matches(previous):
        return
    if not item.still_on_disk(base_path):
        return

    # A worker may have finished during the rest of the page or the BPM pass.
    # Never turn an unavailable read into permission to write a placeholder.
    if previous is None:
        metadata = process_audio_file(item.path, base_path)
        if metadata is None:
            return
        if client.retrieve(collection_name=COLLECTION_NAME, ids=[item.point_id],
                           with_payload=False, with_vectors=False):
            return
    else:
        record = _changed_point(client, item, previous)
        if record is None:
            return
        metadata = {}

    rows = db.get_tracks_for_embedding_reconcile([item.track_id])
    if not rows:
        return
    indexed = rows[0]
    if (indexed["file_path"] != item.relative
            or not item.matches(indexed) or not item.still_on_disk(base_path)):
        return
    metadata["artist"] = indexed.get("artist") or ""
    metadata["artists"] = indexed.get("artists", [])
    metadata["album_artists"] = indexed.get("album_artists", [])
    if previous is None:
        metadata["title"] = indexed.get("title")
        metadata["file_path"] = item.relative
        if indexed.get("genre"):
            metadata["genre"] = indexed["genre"]
        client.upsert(collection_name=COLLECTION_NAME, points=[
            PointStruct(id=item.point_id, vector=[0.0] * VECTOR_SIZE, payload=metadata),
        ])
        logger.info("Новый трек %s, BPM %s", item.path.name, metadata["bpm"])
        return

    if not record.vector:
        # A legacy point with no vector needs a placeholder. Check again after
        # SQLite and file I/O so a worker's new vector wins over that fallback.
        record = _changed_point(client, item, previous)
        if record is None or not item.still_on_disk(base_path):
            return
    from services.loudness_sync_service import has_current_analysis
    payload = record.payload or {}
    reset = not (payload.get("file_path") == item.relative and has_current_analysis(payload, item.stat))
    metadata.update(file_size=item.stat.st_size, file_mtime_ns=item.stat.st_mtime_ns)
    if reset:
        metadata.update(loudness_status="pending", normalization_gain_db=None, loudness_lufs=None,
                        true_peak_db=None, loudness_analysis_version="r128-v1", loudness_error=None,
                        loudness_retry_count=0)
    if record.vector:
        # Merge only our fields. Re-upserting a vector can overwrite a worker's update.
        client.set_payload(collection_name=COLLECTION_NAME, points=[item.point_id], payload=metadata, wait=True)
    else:
        client.upsert(collection_name=COLLECTION_NAME, points=[
            PointStruct(id=item.point_id, vector=[0.0] * VECTOR_SIZE, payload={**payload, **metadata}),
        ])
    if reset and item.still_on_disk(base_path):
        db.reset_track_loudness_pending(item.track_id, file_size=item.stat.st_size,
                                        file_mtime_ns=item.stat.st_mtime_ns, expected_track=indexed)


def _scan_once(client, base_path):
    base_path = base_path.resolve()
    files = _indexed_files(base_path)
    while page := {item.point_id: item for item in islice(files, SCAN_PAGE_SIZE)}:
        try:
            records = client.retrieve(
                collection_name=COLLECTION_NAME, ids=list(page),
                with_payload=["file_size", "file_mtime_ns"], with_vectors=False,
            )
            stamps = {}
            for record in records:
                if record.id not in page or record.id in stamps:
                    raise ValueError("Unexpected point ID in Qdrant scan")
                stamps[record.id] = record.payload or {}
        except Exception as exc:
            # SQLite ingest must continue even if the entire collection is offline.
            logger.warning("Qdrant unavailable for %d scanned files: %s", len(page), exc)
            continue
        for item in page.values():
            try:
                _publish_file(client, item, base_path, stamps.get(item.point_id))
            except Exception as exc:
                logger.warning("Could not publish %s: %s", item.path.name, exc)


def main():
    parser = argparse.ArgumentParser(description="Сканер треков для Puuk")
    parser.add_argument("--reset", action="store_true", help="Принудительно пересоздать коллекцию Qdrant (все векторы будут удалены)")
    parser.add_argument("--resync-loudness", action="store_true", help="Перенести готовые loudness-результаты из Qdrant в локальную SQLite и выйти")
    args = parser.parse_args()

    try:
        client = init_qdrant(reset=args.reset)
    except Exception as exc:
        if args.reset or args.resync_loudness:
            raise
        logger.warning("Qdrant initialization failed; scanning SQLite: %s", exc)
        client = QdrantClient(**QDRANT_CONNECTION)

    try:
        if args.resync_loudness:
            resync_loudness_from_qdrant(client)
            return

        logger.info("Скрипт запущен в режиме постоянного мониторинга (каждые 5 минут).")
        while True:
            try:
                _scan_once(client, Path(MUSIC_DIR))
            except Exception as exc:
                logger.error("Ошибка во время цикла сканирования: %s", exc)

            logger.info("Цикл завершен. Ожидание 5 минут...")
            time.sleep(300)
    finally:
        _close_client(client)


if __name__ == "__main__":
    main()

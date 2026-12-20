"""Персональные жанровые подборки «You'll like this».

Аффинность к жанрам строится из позитивной истории и избранного пользователя.
Подборки — треки SQLite-каталога с опциональным Qdrant-ранжированием по вектору
вкуса; при недоступности Qdrant — детерминированный SQLite-порядок.
Для запусков жанрового микса порядок можно варьировать при создании снимка.
"""
from collections import Counter
import json
import random
from types import SimpleNamespace
from typing import NamedTuple, Optional, TypedDict

from qdrant_client.models import Filter, FieldCondition, MatchValue

import db
from config import COLLECTION_NAME
from repositories import interactions, wave
from services.genre_normalization import extract_genres, normalize_genre
from services.recommendation_service import build_wave_track_payload, client, _ArtistResolver
from user_profile import get_or_compute_user_embedding_fresh

# --- Аффинность к жанрам ---
# Лайк суммарно весит 3.0 за трек (прослушивание 1.0 + бонус 2.0).
FAVORITE_TOTAL_WEIGHT = 3.0
# Не более трёх зачётов прослушиваний одного трека.
MAX_HISTORY_EVENTS_PER_TRACK = 3
# Доля жанрового score и бонуса широты артистов в финальном весе жанра.
GENRE_SCORE_WEIGHT = 0.85
ARTIST_BREADTH_WEIGHT = 0.15
ARTIST_BREADTH_TARGET_ARTISTS = 5

# --- Ранжирование Qdrant-пути ---
FAVORITE_BONUS = 0.15
RECENT_POSITIVE_BONUS = 0.05
ARTIST_REPEAT_PENALTY = 0.05
RECENT_REPEAT_PENALTY = 0.10
# Сколько свежих записей позитивной истории считаются «недавно проигранными».
RECENT_HISTORY_WINDOW = 10
# Размер пула кандидатов из Qdrant.
QDRANT_QUERY_LIMIT = 100
# Близкие оценки могут поменяться местами, большой отрыв сохраняется.
MIX_SCORE_JITTER = 0.25
MIX_OPENING_SIZE = 10

# --- Diversity ---
MAX_TRACKS_PER_ARTIST = 2
MAX_TRACKS_PER_ALBUM = 3

# Минимальный размер секции: меньше — секция не публикуется.
MIN_SECTION_TRACKS = 5


class GenreAffinity(TypedDict):
    genre: str
    score: float
    track_count: int
    artist_count: int


def _artist_key(value) -> Optional[str]:
    """Нормализованный ключ артиста/альбома для сравнения без регистра."""
    if not value:
        return None
    key = " ".join(str(value).casefold().split())
    return key or None


def _input_versions(user_id: int) -> Optional[tuple[int, Optional[str]]]:
    try:
        return wave.wave_input_versions(user_id)
    except Exception as e:
        print(f"[GenreRec] Warning checking profile and catalog versions: {e}")
        return None


class _GenreProfile:
    """Данные одного пользователя для расчёта аффинности и подбора треков."""

    def __init__(self, user_id: int, versions: Optional[tuple[int, Optional[str]]] = None):
        self.user_id = user_id
        self.versions = versions
        self.dislike_ids = db.get_user_dislike_ids(user_id)
        self.history = [str(t) for t in db.get_user_listening_history(user_id)]
        self.favorite_ids = db.get_favorite_track_ids(user_id, for_taste=True)
        self.positive_ids = set(self.history)
        self.fresh_ids = set(self.history[:RECENT_HISTORY_WINDOW])
        self._artist_counts = None
        self._query_key = None
        self._points = []

    def recent_counts(self, resolver: _ArtistResolver) -> dict[str, int]:
        if self._artist_counts is not None:
            return self._artist_counts
        counts = resolver.recent_counts(self.user_id)
        if not resolver.failed:
            self._artist_counts = counts
        return counts

    def genre_points(self) -> list:
        # Даже при одной ревизии вектор может устареть или обновиться после сбоя.
        try:
            vector = get_or_compute_user_embedding_fresh(self.user_id, client)
        except Exception as e:
            print(f"[GenreRec] Warning computing user embedding: {e}")
            return []
        if vector is None:
            return []
        try:
            if self.versions is None:
                return _query_genre_points(vector)
            # Фильтр needs_embedding=False одинаков для всех секций.
            values = vector.tolist() if hasattr(vector, "tolist") else vector
            key = (COLLECTION_NAME, QDRANT_QUERY_LIMIT, tuple(values))
            if key == self._query_key:
                # За время расчёта вектора могли прийти новые реакции.
                if _input_versions(self.user_id) == self.versions:
                    return self._points
                return _query_genre_points(vector)
            points = _query_genre_points(vector)
            self._query_key, self._points = key, points
            return points
        except Exception as e:
            print(f"[GenreRec] Warning querying Qdrant: {e}")
            return []


def _positive_track_weights(profile: _GenreProfile) -> dict[str, float]:
    """Вес каждого позитивного трека: история (до 3 событий) + лайк (итого 3.0).

    Дизлайки исключаются и позитивный профиль не формируют.
    """
    dislike_ids = profile.dislike_ids
    history_counts: Counter = Counter()
    for track_id in profile.history:
        if track_id in dislike_ids:
            continue
        history_counts[track_id] += 1

    weights: dict[str, float] = {}
    for track_id, count in history_counts.items():
        weights[track_id] = float(min(count, MAX_HISTORY_EVENTS_PER_TRACK))

    favorite_ids = profile.favorite_ids - dislike_ids
    for track_id in favorite_ids:
        weights[track_id] = FAVORITE_TOTAL_WEIGHT
    return weights


def get_effective_genres(track: Optional[dict]) -> list[tuple[str, float]]:
    """Возвращает эффективные жанры трека в виде списка пар (genre, confidence_weight).

    Правила приоритета:
    1. Ручной genre (если не пуст) -> нормализованные жанры с весом 1.0.
    2. Автоматические auto_genres от Essentia -> жанры с весами confidence.
    3. При отсутствии обоих -> пустой список.
    """
    if not track:
        return []

    manual_genres = extract_genres(track.get("genre"))
    if manual_genres:
        return [(g, 1.0) for g in manual_genres]

    raw_auto = track.get("auto_genres")
    if not raw_auto:
        return []

    auto_items = None
    if isinstance(raw_auto, list):
        auto_items = raw_auto
    elif isinstance(raw_auto, str):
        try:
            auto_items = json.loads(raw_auto)
        except Exception:
            return []

    if not isinstance(auto_items, list):
        return []

    best_genres: dict[str, tuple[str, float]] = {}
    for item in auto_items:
        if not isinstance(item, dict):
            continue
        name = item.get("name")
        try:
            conf = float(item.get("confidence", 0.0))
        except (ValueError, TypeError):
            continue
        norm_name = normalize_genre(name)
        if not norm_name or conf <= 0.0:
            continue
        key = norm_name.casefold()
        if key not in best_genres or conf > best_genres[key][1]:
            best_genres[key] = (norm_name, conf)

    return list(best_genres.values())


def get_user_genre_affinity(user_id: int) -> list[GenreAffinity]:
    """Аффинность пользователя к жанрам, отсортированная по финальному score desc."""
    return _profile_genre_affinity(_GenreProfile(user_id))


def _profile_genre_affinity(profile: _GenreProfile) -> list[GenreAffinity]:
    weights = _positive_track_weights(profile)
    if not weights:
        return []

    total_weight = sum(weights.values())
    if total_weight <= 0:
        return []

    genre_weight: dict[str, float] = {}
    genre_track_count: dict[str, int] = {}
    genre_artists: dict[str, set[str]] = {}

    # Один batch-SELECT на все позитивные треки вместо get_track на каждый.
    tracks_by_id = db.get_tracks_by_ids(weights.keys())
    resolver = _ArtistResolver()
    resolver.prefetch(tracks_by_id.keys())
    for track_id, weight in weights.items():
        track = tracks_by_id.get(track_id)
        if not track:
            continue
        effective = get_effective_genres(track)
        if not effective:
            continue
        artist_keys = resolver.keys(track, track_id)
        # Мультижанровый трек делит вклад поровну между своими жанрами с учетом весов модели
        weight_per_genre = weight / len(effective)
        for genre, genre_weight_from_model in effective:
            genre_weight[genre] = genre_weight.get(genre, 0.0) + weight_per_genre * genre_weight_from_model
            genre_track_count[genre] = genre_track_count.get(genre, 0) + 1
            genre_artists.setdefault(genre, set()).update(artist_keys)

    affinity: list[GenreAffinity] = []
    for genre, weight in genre_weight.items():
        genre_score = weight / total_weight
        unique_artists = len(genre_artists.get(genre, set()))
        # Нормализованный бонус широты (0..1), вес применяется один раз при суммировании.
        breadth_bonus = min(unique_artists / ARTIST_BREADTH_TARGET_ARTISTS, 1.0)
        affinity.append(
            GenreAffinity(
                genre=genre,
                score=genre_score * GENRE_SCORE_WEIGHT + breadth_bonus * ARTIST_BREADTH_WEIGHT,
                track_count=genre_track_count[genre],
                artist_count=unique_artists,
            )
        )

    affinity.sort(key=lambda item: (-item["score"], item["genre"]))
    return affinity


def get_catalog_genre_affinity(catalog: Optional[list[dict]] = None) -> list[GenreAffinity]:
    """Возвращает жанры каталога для cold-start профиля.

    Автоматические жанры уже являются результатом отбора треков, поэтому при
    отсутствии истории пользователя используем их как fallback вместо пустой
    главной секции. Ручные жанры без пользовательского профиля не участвуют.
    Сортировка стабильная: сначала жанры с большим каталогом.
    catalog позволяет переиспользовать одну выгрузку на запрос.
    """
    tracks = catalog if catalog is not None else db.get_catalog_tracks()
    genre_track_ids: dict[str, set[str]] = {}
    genre_artists: dict[str, set[str]] = {}
    genre_names: dict[str, str] = {}

    resolver = _ArtistResolver()
    resolver.prefetch([str(track["id"]) for track in tracks])
    for track in tracks:
        track_id = str(track["id"])
        artist_keys = resolver.keys(track, track_id)
        for genre, _ in _get_auto_genres(track):
            genre_key = genre.casefold()
            genre_names.setdefault(genre_key, genre)
            genre_track_ids.setdefault(genre_key, set()).add(track_id)
            genre_artists.setdefault(genre_key, set()).update(artist_keys)

    affinity: list[GenreAffinity] = []
    for genre_key, track_ids in genre_track_ids.items():
        if len(track_ids) < MIN_SECTION_TRACKS:
            continue
        genre = genre_names.get(genre_key, genre_key)
        affinity.append(
            GenreAffinity(
                genre=genre,
                score=float(len(track_ids)),
                track_count=len(track_ids),
                artist_count=len(genre_artists.get(genre_key, set())),
            )
        )

    affinity.sort(key=lambda item: (-item["track_count"], item["genre"]))
    return affinity


def _get_auto_genres(track: Optional[dict]) -> list[tuple[str, float]]:
    """Возвращает только auto_genres, без fallback на ручной тег."""
    if not track:
        return []
    raw_auto = track.get("auto_genres")
    if isinstance(raw_auto, str):
        try:
            raw_auto = json.loads(raw_auto)
        except Exception:
            return []
    if not isinstance(raw_auto, list):
        return []

    result: dict[str, tuple[str, float]] = {}
    for item in raw_auto:
        if not isinstance(item, dict):
            continue
        genre = normalize_genre(item.get("name"))
        try:
            confidence = float(item.get("confidence", 0.0))
        except (TypeError, ValueError):
            continue
        if genre and confidence > 0:
            key = genre.casefold()
            if key not in result or confidence > result[key][1]:
                result[key] = (genre, confidence)
    return list(result.values())


def _track_in_genre(track: dict, target_key: str | set[str]) -> bool:
    """Guard жанра: трек обязан иметь целевой жанр среди effective genres."""
    keys = {target_key} if isinstance(target_key, str) else target_key
    return any(g.casefold() in keys for g, _ in get_effective_genres(track))


def _index_genres(catalog: list[dict], target_keys: set[str]) -> dict[str, dict[str, dict]]:
    """В каждом жанре сохраняем первую подходящую строку ID в порядке каталога."""
    by_genre = {key: {} for key in target_keys}
    for track in catalog:
        for name, _ in get_effective_genres(track):
            bucket = by_genre.get(name.casefold())
            if bucket is not None:
                bucket.setdefault(str(track["id"]), track)
    return by_genre


def _genre_candidates(
    target_key: str,
    dislike_ids: set[str],
    exclude_ids: set[str],
    catalog: Optional[list[dict]] = None,
    *,
    by_genre: Optional[dict[str, dict[str, dict]]] = None,
) -> list[dict]:
    """SQLite-треки, чьи нормализованные жанры содержат целевой, без исключённых."""
    if by_genre is None:
        tracks = catalog if catalog is not None else db.get_catalog_tracks()
        by_genre = _index_genres(tracks, {target_key})
    return [track for track_id, track in by_genre[target_key].items()
            if track_id not in dislike_ids and track_id not in exclude_ids]


def _track_order_key(track: dict) -> tuple:
    """Детерминированный порядок трека: artist, album, title, id (без random)."""
    return (
        _artist_key(track.get("artist")) or "",
        _artist_key(track.get("album")) or "",
        " ".join(str(track.get("title") or "").casefold().split()),
        str(track["id"]),
    )


def _sqlite_rank_key(tier: int, track: dict) -> tuple:
    """Детерминированный ключ SQLite-порядка: уровень интереса, затем artist/album/title."""
    return (tier, *_track_order_key(track))


def _ordered_sqlite_candidates(
    candidates: list[dict], favorite_ids: set[str], positive_ids: set[str]
) -> list[dict]:
    """Избранные жанра -> качественно прослушанные -> остальные; стабильная сортировка."""

    def tier(track: dict) -> int:
        track_id = str(track["id"])
        if track_id in favorite_ids:
            return 0
        if track_id in positive_ids:
            return 1
        return 2

    return sorted(candidates, key=lambda t: _sqlite_rank_key(tier(t), t))


def _apply_diversity(ordered: list[dict], limit: int, resolver=None) -> list[dict]:
    """Первый проход — лимиты на артиста/альбом; второй добирает, если альтернатив нет."""
    if limit <= 0:
        return []

    resolver = resolver or _ArtistResolver()
    resolver.prefetch([str(track["id"]) for track in ordered])
    selected: list[dict] = []
    chosen: set[str] = set()
    artist_counts: Counter = Counter()
    album_counts: Counter = Counter()

    for track in ordered:
        if len(selected) >= limit:
            break
        track_id = str(track["id"])
        if track_id in chosen:
            continue
        artist_keys = resolver.keys(track, track_id)
        if any(artist_counts[key] >= MAX_TRACKS_PER_ARTIST for key in artist_keys):
            continue
        album_key = _artist_key(track.get("album"))
        if album_key and album_counts[album_key] >= MAX_TRACKS_PER_ALBUM:
            continue
        selected.append(track)
        chosen.add(track_id)
        artist_counts.update(artist_keys)
        if album_key:
            album_counts[album_key] += 1

    if len(selected) < limit:
        for track in ordered:
            if len(selected) >= limit:
                break
            track_id = str(track["id"])
            if track_id not in chosen:
                selected.append(track)
                chosen.add(track_id)

    return selected


def _query_genre_points(user_vec) -> list:
    """Qdrant-пул по вектору вкуса. Пустая выдача отличается от ошибки запроса."""
    ready_filter = Filter(
        must=[FieldCondition(key="needs_embedding", match=MatchValue(value=False))]
    )
    results = client.query_points(
        collection_name=COLLECTION_NAME,
        query=user_vec.tolist(),
        query_filter=ready_filter,
        limit=QDRANT_QUERY_LIMIT,
        with_payload=True,
    )
    return list(results.points)


def _local_score(track_id: str, favorite_ids: set[str], positive_ids: set[str]) -> float:
    """Честный детерминированный локальный рейтинг из favorite/history бонусов.

    Без Qdrant-score поле score отражает только уровень интереса:
    лайк > качественное прослушивание > остальное. Порядок внутри
    одного уровня задаёт сортировка (artist, album, title, id).
    """
    if track_id in favorite_ids:
        return FAVORITE_BONUS
    if track_id in positive_ids:
        return RECENT_POSITIVE_BONUS
    return 0.0


def _mix_order(
    candidates: list[dict], scores: dict[str, float], fresh_ids: set[str], resolver: _ArtistResolver, limit: int,
) -> list[dict]:
    """Перемешиваем близкие оценки без изменения score в ответе."""
    selected = []
    # Раздельный добор: даже при одном артисте не поднимаем недавние треки
    # выше ещё не звучавших ради лимитов diversity.
    for recent in (False, True):
        group = [t for t in candidates if (str(t["id"]) in fresh_ids) == recent]
        group.sort(key=lambda t: scores[str(t["id"])] + random.uniform(0, MIX_SCORE_JITTER),
                   reverse=True)
        ordered = _apply_diversity(group, len(group), resolver)
        # В начале ищем лучшего кандидата без общих исполнителей с двумя
        # предыдущими треками, затем ослабляем интервал до одного.
        while ordered and len(selected) < min(limit, MIX_OPENING_SIZE):
            for gap in (2, 1):
                avoid = set().union(*(resolver.keys(t, str(t["id"])) for t in selected[-gap:]))
                index = next((i for i, t in enumerate(ordered)
                              if resolver.keys(t, str(t["id"])).isdisjoint(avoid)), None)
                if index is not None:
                    break
            selected.append(ordered.pop(index or 0))
        selected.extend(ordered[:limit - len(selected)])
        if len(selected) >= limit:
            break
    return selected


class _GenreRanking(NamedTuple):
    selected: list[dict]
    ranked_scores: dict[str, float]
    points_by_id: dict
    profile: _GenreProfile


def _rank_genre_playlist(
    user_id: int,
    genre: str,
    limit: int,
    exclude_ids: Optional[set[str]],
    catalog: Optional[list[dict]],
    target_genres: Optional[set[str]],
    preserve_full_coverage: bool,
    randomize: bool,
) -> Optional[_GenreRanking]:
    target = normalize_genre(genre) if genre else None
    target_keys = {name.casefold() for item in (target_genres or ()) if (name := normalize_genre(item))}
    if target:
        target_keys.add(target.casefold())
    if limit <= 0 or not target_keys:
        return None

    profile = _GenreProfile(user_id)
    exclude = set(exclude_ids or set())
    candidates = []
    seen_candidate_ids = set()
    for track in (catalog if catalog is not None else db.get_catalog_tracks()):
        track_id = str(track["id"])
        if track_id in seen_candidate_ids or track_id in profile.dislike_ids or track_id in exclude:
            continue
        if _track_in_genre(track, target_keys):
            candidates.append(track)
            seen_candidate_ids.add(track_id)
    if not candidates:
        return None
    return _rank_candidates(
        profile, candidates, limit, preserve_full_coverage=preserve_full_coverage, randomize=randomize,
    )


def _rank_candidates(
    profile: _GenreProfile,
    candidates: list[dict],
    limit: int,
    *,
    preserve_full_coverage: bool = False,
    randomize: bool = False,
) -> _GenreRanking:
    favorite_ids = profile.favorite_ids
    positive_ids = profile.positive_ids
    fresh_ids = profile.fresh_ids
    resolver = _ArtistResolver()
    recent_artist_counts = profile.recent_counts(resolver)
    candidate_by_id = {str(t["id"]): t for t in candidates}
    resolver.prefetch(candidate_by_id)

    # Свежие прослушивания исключаются, если без них хватает альтернатив.
    non_fresh = [t for t in candidates if str(t["id"]) not in fresh_ids]
    if not preserve_full_coverage and len(non_fresh) >= MIN_SECTION_TRACKS:
        candidates = non_fresh
        candidate_by_id = {str(t["id"]): t for t in candidates}

    def artist_penalty(track):
        track_id = str(track["id"])
        artist_keys = resolver.keys(track, track_id)
        repeats = max((recent_artist_counts.get(key, 0) for key in artist_keys), default=0)
        return ARTIST_REPEAT_PENALTY * repeats

    ranked_scores = {}
    points_by_id = {}
    for point in profile.genre_points():
        track_id = str(point.id)
        track = candidate_by_id.get(track_id)
        if track is None:
            continue
        score = float(point.score)
        if track_id in favorite_ids:
            score += FAVORITE_BONUS
        if track_id in positive_ids:
            score += RECENT_POSITIVE_BONUS
        score -= artist_penalty(track)
        if track_id in fresh_ids:
            score -= RECENT_REPEAT_PENALTY
        ranked_scores[track_id] = score
        points_by_id[track_id] = point

    if randomize:
        # У треков вне top-K нет cosine score. Даём им базу чуть ниже
        # нижней границы выдачи, чтобы даже единственный хит Qdrant
        # не открывал каждый запуск. Без вектора работают локальные бонусы.
        base = min((float(p.score) for p in points_by_id.values()), default=0) - FAVORITE_BONUS
        scores = ranked_scores.copy()
        for track_id, track in candidate_by_id.items():
            if track_id not in scores:
                bonus = _local_score(track_id, favorite_ids, positive_ids)
                scores[track_id] = base + bonus - artist_penalty(track)
        selected = _mix_order(candidates, scores, fresh_ids, resolver, limit)
    else:
        ranked = [candidate_by_id[track_id] for track_id in ranked_scores]
        ranked.sort(key=lambda t: (-ranked_scores[str(t["id"])], *_track_order_key(t)))
        fallback_order = [
            t for t in _ordered_sqlite_candidates(candidates, favorite_ids, positive_ids)
            if str(t["id"]) not in ranked_scores
        ]
        selected = _apply_diversity(ranked + fallback_order, limit, resolver=resolver)
    return _GenreRanking(selected, ranked_scores, points_by_id, profile)


def rank_genre_track_ids(
    user_id: int,
    genre: str,
    limit: int = 20,
    exclude_ids: Optional[set[str]] = None,
    catalog: Optional[list[dict]] = None,
    target_genres: Optional[set[str]] = None,
    preserve_full_coverage: bool = False,
    randomize: bool = False,
) -> list[str]:
    """Порядок для снимка микса без гидратации и сериализации всех страниц."""
    ranking = _rank_genre_playlist(
        user_id, genre, limit, exclude_ids, catalog, target_genres, preserve_full_coverage, randomize,
    )
    return [str(track["id"]) for track in ranking.selected] if ranking else []


def generate_genre_playlist(
    user_id: int,
    genre: str,
    limit: int = 20,
    exclude_ids: Optional[set[str]] = None,
    base_url: str = "",
    catalog: Optional[list[dict]] = None,
    target_genres: Optional[set[str]] = None,
    preserve_full_coverage: bool = False,
    randomize: bool = False,
    *,
    library_favorites: Optional[set[str]] = None,
) -> list[dict]:
    """Персональная пачка треков одного жанра.

    По умолчанию сначала идут совпадения Qdrant с бонусами и штрафами,
    затем остальные треки в детерминированном SQLite-порядке.
    Недавно прослушанные убираются при наличии MIN_SECTION_TRACKS альтернатив.
    randomize варьирует начало микса и сдвигает оставшиеся недавние треки
    в конец. preserve_full_coverage сохраняет их для последующих страниц.
    catalog позволяет переиспользовать одну выгрузку каталога на запрос.
    library_favorites задаёт только отметки is_liked и не влияет на ранжирование.
    """
    ranking = _rank_genre_playlist(
        user_id, genre, limit, exclude_ids, catalog, target_genres, preserve_full_coverage, randomize,
    )
    if not ranking:
        return []
    return _genre_payloads(ranking, base_url, library_favorites)


def _genre_payloads(
    ranking: _GenreRanking, base_url: str, library_favorites: Optional[set[str]],
) -> list[dict]:
    selected, ranked_scores, points_by_id, profile = ranking

    # Batch-гидратация кредов для выбранных строк, у которых нет "artists"
    # (fallback-строки и незагидратированные refill-строки смешанного пути).
    unhydrated_ids = [str(t["id"]) for t in selected if "artists" not in t]
    if unhydrated_ids:
        hydrated = db.get_tracks_by_ids(unhydrated_ids)
        if hydrated:
            selected = [
                {**t, **hydrated[str(t["id"])]} if str(t["id"]) in hydrated else t
                for t in selected
            ]

    if library_favorites is None:
        library_favorites = interactions.get_favorite_ids_for_tracks(
            profile.user_id, (str(track["id"]) for track in selected)
        )
    payloads: list[dict] = []
    for track in selected:
        track_id = str(track["id"])
        if track_id in ranked_scores:
            point = SimpleNamespace(
                id=track_id, payload=points_by_id[track_id].payload, score=ranked_scores[track_id],
            )
            # Строка каталога уже загружена — без повторного db.get_track.
            payloads.append(build_wave_track_payload(point, base_url, library_favorites, db_track=track))
            continue
        payloads.append(
            {
                "id": track_id,
                "track_id": track_id,
                "title": track.get("title"),
                "artist": track.get("artist"),
                "artist_id": track.get("artist_id"),
                "artists": track.get("artists", []),
                "artists_revision": track.get("artists_revision", 0),
                "album_artists": track.get("album_artists", []),
                "album_artists_revision": track.get("album_artists_revision", 0),
                "duration": track.get("duration"),
                "file_path": track.get("file_path"),
                "stream_url": f"{base_url}/api/stream/{track_id}",
                "coverArt": f"{base_url}/api/cover/{track_id}",
                "cover_color": track.get("cover_color"),
                "is_liked": track_id in library_favorites,
                "score": _local_score(track_id, profile.favorite_ids, profile.positive_ids),
            }
        )
    return payloads


def _section_profile(user_id: int, previous: Optional[_GenreProfile] = None) -> _GenreProfile:
    versions = _input_versions(user_id)
    if versions is not None and previous is not None and versions == previous.versions:
        return previous
    return _GenreProfile(user_id, versions)


def get_personalized_genre_sections(
    user_id: int,
    section_limit: int = 3,
    track_limit: int = 20,
    base_url: str = "",
    catalog: Optional[list[dict]] = None,
) -> list[dict]:
    """Секции «{Genre} for you» по топ-жанрам пользователя.

    Сначала жанры фильтруются по достаточности кандидатов (>= MIN_SECTION_TRACKS),
    только затем берётся топ section_limit: жанр без минимальной секции
    не занимает слот. Треки уже выбранных секций исключаются из следующих:
    один трек не попадает в две секции. Случайные жанры-заполнители
    не добавляются.
    """
    # Одна выгрузка каталога (без lyrics) на весь запрос — в том числе для
    # cold-start аффинности: иначе get_catalog_genre_affinity загрузит его
    # повторно. Секции и пайплайн генерации переиспользуют её же.
    catalog = [track for track in (catalog if catalog is not None else db.get_catalog_tracks())
               if not track.get('audio_review_blocked')]

    profile = _section_profile(user_id)
    affinity = _profile_genre_affinity(profile)
    if not affinity:
        affinity = get_catalog_genre_affinity(catalog)
    if not affinity or section_limit <= 0 or track_limit <= 0:
        return []
    profile = _section_profile(user_id, profile)
    dislike_ids = profile.dislike_ids
    by_genre = _index_genres(catalog, {item["genre"].casefold() for item in affinity})
    used_track_ids: set[str] = set()
    rankings: list[tuple[str, _GenreRanking]] = []

    for item in affinity:
        if len(rankings) >= section_limit:
            break
        genre = item["genre"]
        key = genre.casefold()
        available = _genre_candidates(key, dislike_ids, used_track_ids, by_genre=by_genre)
        if len(available) < MIN_SECTION_TRACKS:
            continue
        # Порог секции считается по дизлайкам до обхода каталога. При отборе
        # учитываем изменения во время обхода и между секциями.
        profile = _section_profile(user_id, profile)
        if profile.dislike_ids != dislike_ids:
            available = _genre_candidates(key, profile.dislike_ids, used_track_ids, by_genre=by_genre)
            if not available:
                continue
        ranking = _rank_candidates(profile, available, track_limit)
        used_track_ids.update(str(t["id"]) for t in ranking.selected)
        rankings.append((genre, ranking))

    if not rankings:
        return []
    library_favorites = interactions.get_favorite_ids_for_tracks(user_id, used_track_ids)
    sections: list[dict] = []
    for genre, ranking in rankings:
        slug = genre.lower().replace(" ", "-")
        sections.append(
            {
                "id": f"genre-{slug}",
                "type": "genre",
                "title": f"{genre} for you",
                "description": f"Персональная подборка из жанра {genre}",
                "genre": genre,
                "tracks": _genre_payloads(ranking, base_url, library_favorites),
            }
        )
    return sections

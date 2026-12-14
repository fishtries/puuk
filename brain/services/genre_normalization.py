"""Нормализация жанров: алиасы семейств, разбивка составных строк, канонизация.

Чистый модуль без работы с БД и рекомендациями: только строковые преобразования.
"""
import re
from typing import Optional

# A slash separates tags except inside these Discogs style names.
_GENRE_TAG_RE = re.compile(r"(?:\bRnB/Swing\b|\bCut-up/DJ\b|[^;/,])+", re.I)

# Значения жанра, не несущие информации.
_EMPTY_GENRE_VALUES = {
    "", "unknown", "?", "music", "people & blogs", "entertainment",
    "film & animation", "subgenre",
}

# Таблица алиасов: key (casefold) -> каноническое имя жанра.
_GENRE_ALIASES = {
    "rnb/swing": "RnB/Swing",
    "drum n bass": "Drum & Bass",
    "drum'n'bass": "Drum & Bass",
    "drum 'n' bass": "Drum & Bass",
    "boombap": "Boom Bap",
    "bossanova": "Bossa Nova",
    "rusrap": "Rusrap",
    "hip hop": "Hip-Hop",
    "hip-hop": "Hip-Hop",
    "hiphop": "Hip-Hop",
    "rap": "Hip-Hop",
    "хип-хоп": "Hip-Hop",
    "хип хоп": "Hip-Hop",
    "рэп": "Hip-Hop",
    "джангл": "Jungle",
    "dancepop": "Dance-pop",
    "edm": "EDM",
    "electronic": "Electronic",
    "electronica": "Electronic",
    "electronica music": "Electronic",
    "indie rock": "Indie Rock",
    "indie-rock": "Indie Rock",
    "alternative": "Alternative Rock",
    "alternative rock": "Alternative Rock",
    "alt rock": "Alternative Rock",
    "r&b": "R&B",
    "rnb": "R&B",
    "rhythm and blues": "R&B",
    "house": "House",
    "deep house": "House",
    "progressive house": "House",
}


def normalize_genre(raw_genre: Optional[str]) -> Optional[str]:
    """Канонизирует один жанр: алиасы семейств, trim, первая заглавная.

    Unknown/пустые значения дают None. Поджанры без явного алиаса
    не превращаются в другое семейство: только trim + капитализация.
    """
    if raw_genre is None:
        return None
    cleaned = " ".join(str(raw_genre).replace("\ufeff", "").replace("’", "'").split())
    if cleaned.casefold() in _EMPTY_GENRE_VALUES or not any(c.isalnum() for c in cleaned):
        return None

    alias = _GENRE_ALIASES.get(cleaned.casefold())
    if alias:
        return alias

    # ALL CAPS усмиряем целиком ("JAZZ" -> "Jazz"), иначе только первая буква.
    if cleaned.isupper() and len(cleaned) > 1:
        return cleaned.capitalize()
    return cleaned[0].upper() + cleaned[1:]


def extract_genres(raw_genre: Optional[str]) -> list[str]:
    """Разбивает строку жанров по '/', ';', ',' и нормализует каждую часть.

    Результат уникальный и в порядке первого появления; один трек
    с несколькими жанрами попадает в несколько жанров.
    """
    if raw_genre is None:
        return []

    cleaned = " ".join(str(raw_genre).replace("\ufeff", "").split())

    genres: list[str] = []
    seen: set[str] = set()
    for part in _GENRE_TAG_RE.findall(cleaned):
        normalized = normalize_genre(part)
        if not normalized:
            continue
        key = normalized.casefold()
        if key in seen:
            continue
        seen.add(key)
        genres.append(normalized)
    return genres

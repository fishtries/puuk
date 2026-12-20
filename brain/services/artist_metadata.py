"""Look up artist profiles and portraits across music catalogs and Wikipedia."""
import re
from concurrent.futures import Future, ThreadPoolExecutor
from html import unescape
from html.parser import HTMLParser
from urllib.parse import urlsplit

import requests
from services.external_catalogs import DEEZER_SEARCH_URL, ITUNES_SEARCH_URL

API = "https://www.theaudiodb.com/api/v1/json/123"
IMAGE_HOSTS = {"theaudiodb.com", "www.theaudiodb.com", "r2.theaudiodb.com"}
COMMONS_IMAGE_HOSTS = {"upload.wikimedia.org", "thumb.wikimedia.org"}
WIKIMEDIA_HEADERS = {"User-Agent": "Puuk/1.0 (https://web.puuk.fun)"}
# The installed iOS client only sends the numeric ID. Use distinct ranges
# for Wikipedia so that it can import a result without sending its source.
ID_RANGE = 1_000_000_000_000
SOURCE_IDS = {
    "wikipedia-ru": 1, "wikipedia-en": 2, "deezer": 3, "apple-music": 4,
    "wikimedia-commons": 5, "spotify": 6, "soundcloud": 7,
}
PROVIDERS = {number: provider for provider, number in SOURCE_IDS.items()}
WIKIDATA_API = "https://www.wikidata.org/w/api.php"
ARTIST_SEARCH_ALIASES = {
    "медкид": "madk1d", "мэдкид": "madk1d", "мэд кид": "madk1d",
    "valentin strykalo": "Валентин Стрыкало",
}


def _lookup(endpoint, params):
    response = requests.get(f"{API}/{endpoint}.php", params=params, timeout=(3, 8))
    response.raise_for_status()
    payload = response.json()
    if not isinstance(payload, dict) or "artists" not in payload:
        raise ValueError("Invalid artist search response")
    rows = payload["artists"]
    if rows is None:
        return []
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ValueError("Invalid artist search response")
    return rows


def _text(record, key):
    value = record.get(key)
    return value.strip() if isinstance(value, str) else ""


def _artist_result(provider, source_id, title, *, source_url=None, cover_url=None):
    source_id = int(str(source_id))
    if not title or not 0 < source_id < ID_RANGE:
        raise ValueError("Invalid artist profile")
    return {
        "provider": provider,
        "provider_id": SOURCE_IDS.get(provider, 0) * ID_RANGE + source_id,
        "source_url": source_url,
        "title": title,
        "origin": "",
        "genre": "",
        "biography": "",
        "biography_ru": "",
        "cover_url": cover_url,
    }


def _profile(record):
    image = _text(record, "strArtistThumb")
    parsed = urlsplit(image)
    cover_url = image if (
        parsed.scheme == "https" and parsed.netloc in IMAGE_HOSTS
        and parsed.path.startswith("/images/media/artist/")
    ) else None
    return {
        **_artist_result("theaudiodb", record.get("idArtist"), _text(record, "strArtist"), cover_url=cover_url),
        "origin": _text(record, "strCountry"),
        "genre": _text(record, "strGenre"),
        "biography": _text(record, "strBiographyEN") or _text(record, "strBiography"),
        "biography_ru": _text(record, "strBiographyRU"),
    }


def _commons_files(**selector):
    response = requests.get(
        "https://commons.wikimedia.org/w/api.php",
        params={
            "action": "query", "format": "json", "formatversion": 2,
            "prop": "imageinfo", "iiprop": "url|mime|extmetadata", "iiurlwidth": 640,
            "iiextmetadatafilter": "Artist|Attribution|LicenseShortName",
            **selector,
        },
        headers=WIKIMEDIA_HEADERS,
        timeout=(3, 5),
    )
    response.raise_for_status()
    payload = response.json()
    if not isinstance(payload, dict) or "error" in payload:
        raise ValueError("Invalid Wikimedia Commons response")
    return payload.get("query", {}).get("pages", [])


def _commons_image(file):
    for info in file.get("imageinfo", []):
        image = _text(info, "thumburl")
        parsed = urlsplit(image)
        metadata = info.get("extmetadata", {})
        license_name = _text(metadata.get("LicenseShortName", {}), "value")
        byline = (_text(metadata.get("Attribution", {}), "value")
                  or _text(metadata.get("Artist", {}), "value"))
        author = unescape(re.sub(r"<[^>]*>", "", byline)).strip()
        page_id = file.get("pageid")
        if (info.get("mime") in ("image/jpeg", "image/png", "image/webp")
                and parsed.scheme == "https" and parsed.netloc in COMMONS_IMAGE_HOSTS
                and parsed.path.startswith("/wikipedia/commons/")
                and license_name and author and isinstance(page_id, int) and page_id > 0):
            return image, {
                "author": author, "license": license_name,
                "url": f"https://commons.wikimedia.org/?curid={page_id}",
            }
    return None, None


def _commons_portrait(filename):
    for file in _commons_files(titles=f"File:{filename}"):
        image, credit = _commons_image(file)
        if image:
            return image, credit
    return None, None


def _commons_result(file):
    image, credit = _commons_image(file)
    title = _text(file, "title").removeprefix("File:").rsplit(".", 1)[0]
    if not image or not title:
        return None
    return {
        **_artist_result("wikimedia-commons", file["pageid"], title,
                         source_url=credit["url"], cover_url=image),
        "portrait_credit": credit,
        "portrait_only": True,
    }


def _search_commons(query):
    phrase = query.replace('"', ' ').strip()
    if not phrase:
        return []
    files = _commons_files(
        generator="search", gsrnamespace=6, gsrlimit=8,
        gsrsearch=f'intitle:"{phrase}" filetype:bitmap',
    )
    ranked = sorted(files, key=lambda file: file.get("index", 0))
    return [result for file in ranked if (result := _commons_result(file))]


def _wikipedia_profile(language, **selector):
    response = requests.get(
        f"https://{language}.wikipedia.org/w/api.php",
        params={
            "action": "query", "format": "json", "formatversion": 2,
            "redirects": 1, "prop": "extracts|pageprops|pageimages",
            "exintro": 1, "explaintext": 1, "ppprop": "disambiguation",
            "piprop": "name", "pilicense": "free",
            **selector,
        },
        headers=WIKIMEDIA_HEADERS,
        timeout=(3, 5),
    )
    response.raise_for_status()
    payload = response.json()
    pages = payload.get("query", {}).get("pages") if isinstance(payload, dict) else None
    if not isinstance(pages, list):
        raise ValueError("Invalid Wikipedia response")
    for page in pages:
        page_id = page.get("pageid")
        title = _text(page, "title")
        summary = _text(page, "extract")
        if (page.get("ns") != 0 or "disambiguation" in page.get("pageprops", {})
                or not isinstance(page_id, int) or page_id <= 0 or not title or not summary):
            continue
        cover_url, portrait_credit = None, None
        if filename := _text(page, "pageimage"):
            try:
                cover_url, portrait_credit = _commons_portrait(filename)
            except (requests.RequestException, ValueError):
                pass
        return {
            **_artist_result(f"wikipedia-{language}", page_id, title,
                             source_url=f"https://{language}.wikipedia.org/?curid={page_id}", cover_url=cover_url),
            "biography": summary if language == "en" else "",
            "biography_ru": summary if language == "ru" else "",
            "portrait_credit": portrait_credit,
        }
    return None


def _catalog_json(url, params=None):
    response = requests.get(url, params=params, headers=WIKIMEDIA_HEADERS, timeout=(2, 4))
    response.raise_for_status()
    payload = response.json()
    if not isinstance(payload, dict):
        raise ValueError("Invalid artist catalog response")
    return payload


def _deezer_result(record):
    artist_id = record.get("id")
    image = _text(record, "picture_xl") or _text(record, "picture_big")
    parsed = urlsplit(image)
    if (parsed.scheme != "https" or parsed.netloc != "cdn-images.dzcdn.net"
            or not re.fullmatch(r"/images/artist/[a-f0-9]{32}/[^/]+\.jpg", parsed.path)):
        return None
    url = f"https://www.deezer.com/artist/{int(str(artist_id))}"
    return {
        **_artist_result("deezer", artist_id, _text(record, "name"), source_url=url, cover_url=image),
        "portrait_credit": {"url": url},
        "portrait_only": True,
    }


def _search_deezer(query):
    payload = _catalog_json(f"{DEEZER_SEARCH_URL}/artist", {"q": query, "limit": 4})
    rows = payload.get("data")
    if not isinstance(rows, list):
        raise ValueError("Invalid Deezer artist search response")
    return [result for row in rows if isinstance(row, dict) and (result := _deezer_result(row))]


def _apple_artists(endpoint, params):
    url = ITUNES_SEARCH_URL.removesuffix("/search") + "/" + endpoint
    rows = _catalog_json(url, {**params, "country": "US"}).get("results")
    if not isinstance(rows, list):
        raise ValueError("Invalid Apple Music artist response")
    return [
        {
            **_artist_result("apple-music", row["artistId"], _text(row, "artistName"),
                             source_url=f"https://music.apple.com/us/artist/{int(str(row['artistId']))}"),
            "genre": _text(row, "primaryGenreName"),
        }
        for row in rows if isinstance(row, dict) and row.get("wrapperType") == "artist" and row.get("artistId")
    ]


class _ApplePortrait(HTMLParser):
    image = None

    def handle_starttag(self, tag, attrs):
        if tag != "meta" or self.image:
            return
        meta = dict(attrs)
        if meta.get("property") != "og:image":
            return
        image = meta.get("content") or ""
        url = urlsplit(image)
        if (url.scheme == "https" and re.fullmatch(r"is\d+-ssl\.mzstatic\.com", url.netloc)
                and re.match(r"/image/thumb/AMCArtistImages\d*/", url.path)):
            self.image = image


def _add_apple_portrait(row):
    try:
        response = requests.get(row["source_url"], timeout=(3, 5))
        response.raise_for_status()
        parser = _ApplePortrait()
        parser.feed(response.content.decode("utf-8", errors="replace"))
    except (requests.RequestException, ValueError):
        return row
    if parser.image:
        row["cover_url"] = parser.image
        row["portrait_credit"] = {"url": row["source_url"]}
    return row


def _linked_artist_portraits(entity_id, provider=None):
    entities = _catalog_json(WIKIDATA_API, {
        "action": "wbgetentities", "ids": f"Q{entity_id}", "props": "claims", "format": "json",
    })
    claims = entities.get("entities", {}).get(f"Q{entity_id}", {}).get("claims", {})
    profiles = []
    for source, prop in (("spotify", "P1902"), ("soundcloud", "P3040")):
        if provider and provider != source:
            continue
        preferred = [claim for claim in claims.get(prop, []) if claim.get("rank") != "deprecated"]
        for claim in preferred[:1]:
            value = claim.get("mainsnak", {}).get("datavalue", {}).get("value")
            if not isinstance(value, str):
                continue
            if source == "spotify" and re.fullmatch(r"[A-Za-z0-9]{22}", value):
                link = f"https://open.spotify.com/artist/{value}"
                endpoint = "https://open.spotify.com/oembed"
                image_pattern = r"(?:i\.scdn\.co|image-cdn-[a-z]+\.spotifycdn\.com)/image/[a-f0-9]+"
            elif source == "soundcloud" and re.fullmatch(r"[a-zA-Z0-9_-]+", value):
                link = f"https://soundcloud.com/{value}"
                endpoint = "https://soundcloud.com/oembed"
                image_pattern = r"i\d+\.sndcdn\.com/avatars-[^/]+\.jpg"
            else:
                continue
            try:
                data = _catalog_json(endpoint, {"url": link, "format": "json"})
                title = _text(data, "title")
                image = _text(data, "thumbnail_url")
                url = urlsplit(image)
                if not title or url.scheme != "https" or not re.fullmatch(image_pattern, url.netloc + url.path):
                    continue
                profiles.append({
                    **_artist_result(source, entity_id, title, source_url=link, cover_url=image),
                    "portrait_credit": {"url": link},
                    "portrait_only": True,
                })
                break
            except (requests.RequestException, ValueError):
                continue
    return profiles


def _search_linked_artists(query):
    lang = "ru" if re.search(r"[А-Яа-яЁё]", query) else "en"
    payload = _catalog_json(WIKIDATA_API, {
        "action": "wbsearchentities", "search": query, "language": lang, "format": "json", "limit": 4,
    })
    for item in payload.get("search", []):
        entity_id = _text(item, "id")
        name = _text(item.get("match", {}), "text")
        if re.fullmatch(r"Q\d+", entity_id) and name.casefold() == query.casefold():
            return _linked_artist_portraits(int(entity_id[1:]))
    return []


def _search_wikipedia(query):
    language = "ru" if re.search(r"[А-Яа-яЁё]", query) else "en"
    profile = _wikipedia_profile(language, titles=query.replace("|", " "))
    return [profile] if profile else []


def _search_theaudiodb(query):
    return [_profile(row) for row in _lookup("search", {"s": query})[:4]]


def _search_apple(query):
    rows = _apple_artists("search", {"term": query, "entity": "musicArtist", "limit": 4})
    if rows:
        match = next((row for row in rows if row["title"].casefold() == query.casefold()), rows[0])
        _add_apple_portrait(match)
    return rows


def search(query):
    query = ARTIST_SEARCH_ALIASES.get(query.casefold(), query)
    providers = (_search_theaudiodb, _search_deezer, _search_wikipedia, _search_commons, _search_apple, _search_linked_artists)
    results = []
    failures = []
    # The synchronous route already has a worker. Run the last provider there
    # while the others are in flight, then collect in the original order.
    with ThreadPoolExecutor(max_workers=len(providers) - 1) as pool:
        pending = [pool.submit(provider, query) for provider in providers[:-1]]
        last = Future()
        try:
            last.set_result(providers[-1](query))
        except BaseException as exc:
            last.set_exception(exc)
        for request in (*pending, last):
            try:
                results.extend(request.result())
            except (requests.RequestException, ValueError, KeyError) as exc:
                failures.append(exc)
    if len(failures) == len(providers):
        raise failures[0]
    exact_name = query.casefold()
    if any(row["title"].casefold() == exact_name for row in results):
        # Discourage replacing a portrait with a similar artist returned by catalog search.
        results = [
            row for row in results
            if row["title"].casefold() == exact_name or row["provider"] in (
                "wikipedia-ru", "wikipedia-en", "wikimedia-commons", "spotify", "soundcloud",
            )
        ]
    ranked = sorted(results, key=lambda row: (not row["cover_url"], row["title"].casefold() != exact_name))
    distinct = []
    seen_photos = set()
    for row in ranked:
        if row["cover_url"]:
            key = (row.get("portrait_credit") or {}).get("url") or row["cover_url"].split("?", 1)[0]
            if key in seen_photos:
                continue
            seen_photos.add(key)
        distinct.append(row)
    return distinct


def by_id(provider_id, provider="theaudiodb"):
    source_number, source_id = divmod(provider_id, ID_RANGE)
    source = PROVIDERS.get(source_number) if source_number else "theaudiodb"
    if not source or not source_id or provider not in ("theaudiodb", source):
        return None
    if source.startswith("wikipedia-"):
        return _wikipedia_profile(source[-2:], pageids=source_id)
    if source == "deezer":
        payload = _catalog_json(f"{DEEZER_SEARCH_URL.removesuffix('/search')}/artist/{source_id}")
        return _deezer_result(payload) if payload.get("id") == source_id else None
    if source == "wikimedia-commons":
        for file in _commons_files(pageids=source_id):
            if file.get("pageid") == source_id:
                return _commons_result(file)
        return None
    if source == "apple-music":
        rows = _apple_artists("lookup", {"id": source_id})
        row = next((row for row in rows if row["provider_id"] == provider_id), None)
        return _add_apple_portrait(row) if row else None
    if source in ("spotify", "soundcloud"):
        return next(iter(_linked_artist_portraits(source_id, source)), None)
    for row in _lookup("artist", {"i": provider_id}):
        profile = _profile(row)
        if profile["provider_id"] == provider_id:
            return profile
    return None


def download_portrait(profile, limit):
    # Only normalised provider results can reach here. Keep the request on its CDN.
    with requests.get(profile["cover_url"], headers=WIKIMEDIA_HEADERS, timeout=(3, 8),
                      stream=True, allow_redirects=False) as response:
        if response.status_code != 200:
            raise ValueError("Artist portrait unavailable")
        data = bytearray()
        for chunk in response.iter_content(64 * 1024):
            if len(data) + len(chunk) > limit:
                raise ValueError("Artist portrait too large")
            data.extend(chunk)
        return bytes(data)

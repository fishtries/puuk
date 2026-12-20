"""Compatibility facade over repositories/.

Historical public API: `import db; db.<function>()`.
Every symbol is re-exported unchanged from domain repositories so that
callers (api, routers, services, bot, tests) keep working untouched.

New code should import from `repositories` directly.
"""
from repositories.base import get_connection, bump_catalog_version, get_catalog_version
from repositories.schema import init_db, apply_migrations, _ensure_columns
from repositories.users import (
    create_user,
    get_user_by_id,
    revoke_access_token,
    get_user_by_username,
    get_user_by_telegram_id,
    update_user_password,
    link_user_telegram,
    list_users,
    delete_user,
    create_auth_code,
    verify_and_consume_auth_code,
)
from repositories.interactions import (
    add_favorite,
    remove_favorite,
    is_favorite,
    get_user_favorites,
    get_favorite_track_ids,
    get_favorites_fingerprint,
    add_history,
    set_track_rating,
    get_user_history,
    get_user_bot_imports,
    get_user_vault_tracks,
    add_dislike,
    remove_dislike,
    get_user_dislike_ids,
)
from repositories.albums import (
    get_all_albums,
    add_or_get_album,
    get_album_tracks,
    resolve_album,
    get_album,
    find_album_by_identity,
    get_albums_catalog_rows,
    update_album_fields,
    rebind_tracks_to_album,
    merge_album_into,
    delete_empty_albums,
    backfill_album_identities,
    normalize_text,
    UNKNOWN_ALBUM_TITLE,
    VARIOUS_ARTISTS,
    UNCHANGED,
)
from repositories.tracks import (
    get_all_tracks,
    get_tracks_page,
    get_tracks_by_ids,
    get_catalog_tracks,
    get_worker_track_files,
    get_tracks_for_embedding_reconcile,
    get_track_artist_map,
    get_track,
    get_track_cover_identity,
    delete_track,
    search_tracks,
    search_collection_tracks,
    search_all,
    add_or_update_track,
    update_track_cover_color,
    update_track_lyrics,
    update_track_lyrics_data,
    set_track_synced_reference,
    set_track_reference_search_status,
    update_track_metadata,
    update_track_metadata_from_audio,
    UNCHANGED,
    log_mutation_journal,
    update_mutation_journal,
    get_uncommitted_mutations,
    update_track_auto_genres,
    get_pending_auto_genre_syncs,
    mark_auto_genre_sync_complete,
    mark_auto_genre_failed,
    reset_failed_auto_genres,
    update_track_loudness,
    set_track_loudness_status,
    reset_track_loudness_pending,
    reset_failed_loudness,
    get_track_word_lyrics,
    get_track_word_lyrics_record,
    upsert_track_word_lyrics,
    delete_track_word_lyrics,
    set_track_word_lyrics_active,
)
from repositories.playlists import (
    get_all_playlists,
    create_playlist,
    get_playlist,
    get_playlist_tracks,
    add_track_to_playlist,
    reorder_playlist_tracks,
    remove_track_from_playlist,
    delete_playlist,
    update_playlist,
)
from repositories.wave import (
    get_user_embedding,
    set_user_embedding,
    get_user_embedding_metadata,
    add_wave_feedback,
    get_user_listening_history,
    get_recent_artists,
    update_track_stats,
    get_user_profile_stats,
    get_wave_stats_summary,
)

# init_db runs on import (historical behavior relied upon by bot/scripts).
init_db()

import type { MetadataSearchResultDTO, Track, TrackEditPayloadDTO } from '../../types/track.ts';

export function trackFields(track: Track) {
  return {
    title: track.title || '',
    artist: track.artist || '',
    album: track.album || '',
    album_artist: track.album_artist || '',
    year: String(track.year ?? ''),
    genre: track.genre || '',
    track_number: String(track.track_number || (track.album_track_position ?? '')),
    disc_number: String(track.disc_number ?? ''),
    comment: track.comment || '',
    lyrics: track.lyrics || '',
  };
}

export type TagFields = ReturnType<typeof trackFields>;
export type TagDraft = Partial<Omit<TagFields, 'album_artist'>>;
export type CoverEdit =
  | { action: 'keep' | 'remove' }
  | { action: 'replace'; url: string }
  | { action: 'replace'; dataUrl: string; mime: string };

// Provider display names are useful for lyrics lookup but cannot describe
// the order or identity of the library's artist credits.
export function metadataFields(result: MetadataSearchResultDTO): TagDraft {
  const fields: TagDraft = {};
  for (const key of ['title', 'album', 'genre', 'year', 'track_number', 'disc_number'] as const) {
    const value = result[key];
    if (value != null && String(value).trim()) fields[key] = String(value).trim();
  }
  return fields;
}

export function trackPatch(original: TagFields, draft: TagDraft, cover: CoverEdit): TrackEditPayloadDTO {
  const patch: TrackEditPayloadDTO = {};
  for (const key of Object.keys(draft) as (keyof TagDraft)[]) {
    const value = draft[key];
    if (value === undefined) continue;
    if (key === 'lyrics') {
      if (value !== original.lyrics) patch.lyrics = value;
    } else if (value.trim() !== original[key].trim()) {
      patch[key] = value.trim() || (key === 'title' || key === 'artist' ? '' : null);
    }
  }
  if (patch.track_number !== undefined) {
    const position = patch.track_number?.match(/^\d+/);
    patch.album_track_position = position ? Number(position[0]) : null;
  }
  if (cover.action === 'remove') patch.cover_action = 'remove';
  if (cover.action === 'replace') {
    patch.cover_action = 'replace';
    if ('url' in cover) patch.cover_url = cover.url;
    else {
      patch.cover_base64 = cover.dataUrl.slice(cover.dataUrl.indexOf(',') + 1);
      patch.cover_mime = cover.mime;
    }
  }
  return patch;
}

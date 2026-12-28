import type { Track } from '../types/track.ts';

/** Сколько рекомендаций запрашивать у бэкенда за раз. */
export const WAVE_BATCH_SIZE = 8;

/** Когда в буфере остаётся столько треков — пора подгружать следующую пачку. */
export const WAVE_PREFETCH_THRESHOLD = 2;

/** Сколько будущих треков разрешено держать в очереди Волны. */
export const WAVE_MAX_BUFFER_SIZE = 15;

/** Сколько ID проигранных треков помнить в рамках одной сессии Волны. */
export const WAVE_MAX_SESSION_HISTORY = 100;

/** Максимум ID, передаваемых бэкенду в exclude_track_ids. */
export const WAVE_MAX_EXCLUDE_IDS = 100;

function normalized(value?: string) {
  return value?.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ') ?? '';
}

// A display credit can be formatted differently by the original file and
// the provider. Only use this comparison for automatic Wave selection.
function sameLead(a: Track, b: Track) {
  if (a.artists?.[0]?.id && a.artists[0].id === b.artists?.[0]?.id) return true;
  const left = normalized(a.artist).replace(/\s*[,/]\s*/g, ',');
  const right = normalized(b.artist).replace(/\s*[,/]\s*/g, ',');
  return !!left && !!right && left !== 'неизвестный исполнитель' &&
    (left === right || left.startsWith(right + ',') || right.startsWith(left + ','));
}

function sameRecording(a: Track, b: Track) {
  if (a.content_version && a.content_version === b.content_version) return true;
  // Two encodes may differ by a few frames. Avoid grouping tracks on a
  // shared name, rounded length or a similar-sounding artist alone.
  if (!(a.duration > 0 && b.duration > 0 && Math.abs(a.duration - b.duration) <= 0.1)) return false;
  if (!sameLead(a, b)) return false;
  const left = normalized(a.title);
  const right = normalized(b.title);
  if (!left || !right) return false;
  if (left === right) return true;

  // A single can also have an attribution appended after a dash in one
  // provider's title. Require the single's album to corroborate the short title.
  const [short, long] = left.length < right.length ? [left, right] : [right, left];
  if (short !== normalized(a.album) && short !== normalized(b.album)) return false;
  const suffix = long.slice(short.length);
  return long.startsWith(short) && /^ [-–—] .+/.test(suffix) &&
    !/remix|\bmix\b|live|acoustic|edit|instrumental|version|remaster|slowed|sped[ -]?up|ремикс|версия|акустик/.test(suffix);
}

/** Keep recommendation order and filter copies even across Wave batches. */
export function mergeWaveTracks(
  existing: Track[], incoming: Track[], excludedIds: Set<string>, history: Track[] = [],
): Track[] {
  const seen = new Set<string>(excludedIds);
  const recordings = history.filter(track => excludedIds.has(track.id));
  const merged: Track[] = [];

  for (const track of [...existing, ...incoming]) {
    if (!track?.id || seen.has(track.id)) continue;
    seen.add(track.id);
    if (!track.queuedNext && recordings.some(other => sameRecording(track, other))) continue;
    recordings.push(track);
    merged.push(track);
  }

  return merged;
}

/**
 * Будущие треки очереди Волны: всё после текущей позиции, что ещё не проиграно.
 * Используется, чтобы понять, нужна ли предзагрузка.
 */
export function upcomingWaveTracks(queue: Track[], currentTrackIndex: number, playedIds: string[]): Track[] {
  const current = queue[currentTrackIndex];
  if (!current) return [];
  return mergeWaveTracks([], queue.slice(currentTrackIndex + 1), new Set([...playedIds, current.id]), [current]);
}

/**
 * Очередь Волны перед добавлением новой пачки: удаляет уже проигранные треки
 * до текущей позиции, чтобы очередь и `currentTrackIndex` не росли бесконечно.
 * Текущий трек и будущий буфер при этом сохраняются, порядок не меняется.
 *
 * Возвращает новую очередь, начинающуюся с текущего трека (индекс 0).
 */
export function compactWaveQueue(
  queue: Track[],
  currentTrackIndex: number,
  playedIds: string[],
  maxBufferSize: number = WAVE_MAX_BUFFER_SIZE
): Track[] {
  if (currentTrackIndex < 0 || currentTrackIndex >= queue.length) return queue;

  const current = queue[currentTrackIndex];
  return [current, ...upcomingWaveTracks(queue, currentTrackIndex, playedIds).slice(0, maxBufferSize)];
}

/** Ограничивает список проигранных ID последними записями (самые свежие — в конце). */
export function trimPlayedIds(playedIds: string[], limit: number = WAVE_MAX_SESSION_HISTORY): string[] {
  return playedIds.length > limit ? playedIds.slice(playedIds.length - limit) : playedIds;
}

export interface WaveExclusionSets {
  /** Недавно проигранное: ослабляется первым. */
  excludeTrackIds: string[];
  /** Треки в текущей очереди: не должны возвращаться, пока есть альтернативы. */
  queuedTrackIds: string[];
}

/**
 * Делит исключения на два уровня, чтобы бэкенд не подсунул обратно трек,
 * который всё ещё лежит в буфере плеера, раньше, чем реально проигранный.
 */
export function buildWaveExclusions(
  currentTrack: Track | null,
  queue: Track[],
  playedIds: string[],
  limit: number = WAVE_MAX_EXCLUDE_IDS
): WaveExclusionSets {
  const queued = new Set<string>();
  for (const track of queue) {
    if (track?.id && track.id !== currentTrack?.id) queued.add(track.id);
  }

  const excludeTrackIds: string[] = [];
  const seen = new Set<string>([...queued, currentTrack?.id ?? '']);

  for (const id of playedIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    excludeTrackIds.push(id);
  }

  return {
    excludeTrackIds: excludeTrackIds.slice(-limit),
    queuedTrackIds: Array.from(queued).slice(-limit),
  };
}

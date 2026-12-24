import { authFetch, getAuthSessionGeneration, SERVER_URL } from './api';
import { normalizeTrack } from '../domain/trackAdapter';
import { localGenreCatalog, localGenrePage, saveGenreProjection } from '../../offline/genreMixes';
import { getOfflineSession, isOfflineSessionCurrent } from '../../offline/session';

function context({ session = getOfflineSession(), signal, offline }) {
  const generation = getAuthSessionGeneration();
  function assertCurrent() {
    if (signal?.aborted || generation !== getAuthSessionGeneration()
      || (session && (!isOfflineSessionCurrent(session) || session.owner.origin !== SERVER_URL))
      || (offline && !session)) {
      throw Object.assign(new Error('Genre request cancelled'), { name: 'AbortError' });
    }
  }
  assertCurrent();
  return { session, assertCurrent };
}

async function json(path, options) {
  const response = await authFetch('/api/genre-mixes/' + path, options);
  if (!response.ok) throw Object.assign(new Error('HTTP ' + response.status), { status: response.status });
  return response.json();
}

let catalogSequence = 0;
let savedSequence = 0;

export async function getGenreCatalog(options = {}) {
  const { session, assertCurrent } = context(options);
  if (options.offline) {
    const result = await localGenreCatalog(session, assertCurrent);
    assertCurrent();
    return result;
  }
  const sequence = ++catalogSequence;
  const catalog = await json('catalog', { signal: options.signal, background: options.background });
  assertCurrent();
  if (typeof catalog?.version !== 'string' || !Array.isArray(catalog.styles) || !Array.isArray(catalog.families)
    || !catalog.memberships || typeof catalog.memberships !== 'object' || Array.isArray(catalog.memberships)
    || !Object.values(catalog.memberships).every(Array.isArray)) throw new Error('Invalid genre catalog');
  if (session) {
    await saveGenreProjection(catalog, session, assertCurrent, () => sequence > savedSequence);
    assertCurrent();
    savedSequence = Math.max(sequence, savedSequence);
  }
  return catalog;
}

export async function getTrackAuroraHint(id, signal) {
  const { assertCurrent } = context({ signal });
  const data = await json('aurora/' + encodeURIComponent(id), {
    signal, background: true, retry: 0, timeout: 3000,
  });
  assertCurrent();
  return data?.aurora_family
    ? { aurora_family: data.aurora_family, aurora_style: data.aurora_style }
    : null;
}

const fold = text => String(text ?? '').normalize('NFKC').trim().toLowerCase();
const styleNames = new WeakMap();

function foldedNames(style) {
  const cached = styleNames.get(style);
  const { name_ru, name_en, aliases } = style;
  if (cached && cached.name_ru === name_ru && cached.name_en === name_en &&
      cached.aliases.length === (aliases?.length ?? 0) &&
      cached.aliases.every((alias, index) => alias === aliases[index])) return cached.names;

  const copy = [...(aliases ?? [])];
  const names = [name_ru, name_en, ...copy].map(fold);
  styleNames.set(style, { name_ru, name_en, aliases: copy, names });
  return names;
}

export function searchGenreStyles(catalog, query) {
  const term = fold(query);
  if (!term) return [];
  return (catalog?.styles ?? []).filter(style =>
    style && typeof style === 'object' && foldedNames(style).some(name => name.includes(term)));
}

export async function getGenrePage(request, options = {}) {
  const { session, assertCurrent } = context(options);
  if (!['family', 'style'].includes(request.kind) || !request.id || !request.run_id
    || !Number.isSafeInteger(request.limit) || request.limit < 1) throw new Error('Invalid genre page request');
  const page = options.offline
    ? await localGenrePage(request, session, assertCurrent)
    : await json('page', { method: 'POST', body: request, signal: options.signal });
  assertCurrent();
  if (!Array.isArray(page?.tracks) || typeof page.exhausted !== 'boolean'
    || (page.exhausted ? page.next_cursor !== null : !page.tracks.length || !page.next_cursor)) {
    throw new Error('Invalid genre page');
  }
  const tracks = page.tracks.map(track => normalizeTrack(track, { serverUrl: SERVER_URL }));
  if (tracks.some(track => !track)) throw new Error('Invalid genre track');
  return { ...page, tracks };
}

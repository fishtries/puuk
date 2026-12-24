import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { listPlayableTracks } from './index';
import { ownerKey } from './session';
import { offlineDatabase } from './storage';
import { readWavePlan } from './wavePlan';

const emptyCatalog = () => ({ version: '', families: [], styles: [], memberships: {} });

async function database() {
  const db = await offlineDatabase();
  db.execSync('CREATE TABLE IF NOT EXISTS genre_projection (owner TEXT PRIMARY KEY, catalog TEXT NOT NULL)');
  return db;
}

export async function saveGenreProjection(catalog, session, assertCurrent, canWrite) {
  const db = await database();
  assertCurrent();
  if (canWrite()) db.runSync('INSERT OR REPLACE INTO genre_projection VALUES (?,?)',
    ownerKey(session.owner), JSON.stringify(catalog));
}

async function readGenreInventory(session, assertCurrent) {
  const db = await database();
  assertCurrent();
  const row = db.getFirstSync('SELECT catalog FROM genre_projection WHERE owner=?', ownerKey(session.owner));
  if (!row) return null;
  const projection = JSON.parse(row.catalog);
  const [playable, plan] = await Promise.all([listPlayableTracks(session), readWavePlan(session)]);
  assertCurrent();
  const blocked = new Set((plan?.blocked ?? []).map(String));
  return { projection, playable, blocked, starts: plan?.starts ?? [] };
}

export async function localGenreCatalog(session, assertCurrent) {
  const inventory = await readGenreInventory(session, assertCurrent);
  if (!inventory) return emptyCatalog();
  const { projection, playable, blocked } = inventory;
  const parents = new Map(projection.styles.map(style => [style.id, style.parent_id]));
  const styleCounts = new Map();
  const familyCounts = new Map();
  const memberships = Object.create(null);
  for (const track of playable) {
    const id = String(track.id);
    const styles = projection.memberships[id];
    if (blocked.has(id) || memberships[id] || !Array.isArray(styles) || !styles.length) continue;
    memberships[id] = [...new Set(styles)];
    const families = new Set();
    for (const style of memberships[id]) {
      styleCounts.set(style, (styleCounts.get(style) ?? 0) + 1);
      if (parents.get(style)) families.add(parents.get(style));
    }
    for (const family of families) familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1);
  }
  const counted = (entries, counts) => entries.filter(entry => counts.has(entry.id))
    .map(entry => ({ ...entry, track_count: counts.get(entry.id) }))
    .sort((a, b) => b.track_count - a.track_count || a.id.localeCompare(b.id));
  return { version: projection.version, memberships,
    families: counted(projection.families, familyCounts), styles: counted(projection.styles, styleCounts) };
}

function rankedCandidates({ projection, playable, blocked, starts }, kind, id, excluded) {
  const styles = new Set(projection.styles.filter(style => kind === 'style'
    ? style.id === id : style.parent_id === id).map(style => style.id));
  const ranks = new Map();
  const candidates = [];
  for (const track of playable) {
    const key = String(track.id);
    if (blocked.has(key) || excluded.has(key) || ranks.has(key)) continue;
    const memberships = projection.memberships[key];
    if (!Array.isArray(memberships) || !memberships.some(style => styles.has(style))) continue;
    ranks.set(key, Infinity);
    candidates.push(track);
  }
  // Keep the last rank of each ID, with unranked tracks ordered by ID at the end.
  starts.forEach((start, rank) => {
    const key = String(start);
    if (ranks.has(key)) ranks.set(key, rank);
  });
  return candidates.sort((a, b) => ranks.get(String(a.id)) - ranks.get(String(b.id))
    || String(a.id).localeCompare(String(b.id)));
}

export async function localGenrePage(request, session, assertCurrent) {
  const inventory = await readGenreInventory(session, assertCurrent);
  const { kind, id, run_id, limit, cursor, exclude_ids = [] } = request;
  const excluded = new Set(exclude_ids.map(String));
  const candidates = inventory ? rankedCandidates(inventory, kind, id, excluded) : [];
  const version = inventory ? inventory.projection.version : '';
  // Bind the offset to this activation, scope and ordered inventory. A removed
  // file or changed ranking must never move an old offset onto a different row.
  const snapshot = JSON.stringify([ownerKey(session.owner), session.activationId, version, run_id,
    kind, id, limit, [...excluded].sort(), candidates.map(track => track.id)]);
  const prefix = bytesToHex(sha256(utf8ToBytes(snapshot))) + '.';
  let offset = 0;
  if (cursor != null) {
    offset = Number(String(cursor).slice(prefix.length));
    if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= candidates.length || cursor !== prefix + offset) {
      throw Object.assign(new Error('Stale genre cursor'), { status: 409 });
    }
  }
  const end = offset + limit;
  const exhausted = end >= candidates.length;
  return { tracks: candidates.slice(offset, end), exhausted, next_cursor: exhausted ? null : prefix + end };
}

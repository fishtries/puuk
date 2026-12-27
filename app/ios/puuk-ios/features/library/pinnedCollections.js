import { File, Paths } from 'expo-file-system';
import { hashString, normalizeServerUrl } from '../../shared/api/apiCache';

// Serialize the entire read/modify/write, including loads during remount.
let pending = Promise.resolve();

function serialize(operation) {
  const result = pending.then(operation);
  pending = result.catch(() => {});
  return result;
}

function pinFile({ serverUrl, userId }) {
  const server = normalizeServerUrl(serverUrl);
  if (!server || userId == null) return null;
  const owner = JSON.stringify([server, String(userId)]);
  const name = `library-pins-${hashString(owner)}`;
  return { owner, name, file: new File(Paths.document, name + '.json') };
}

export const defaultLibraryPins = Object.freeze(['favorites', 'downloaded']);
const validKey = /^(favorites|downloaded|(album|artist|playlist)-.+)$/;

async function read(scope) {
  if (!scope) return [];
  if (!scope.file.exists) return defaultLibraryPins;
  const text = await scope.file.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return defaultLibraryPins;
  }
  if (data?.owner !== scope.owner) return defaultLibraryPins;
  if (data.version === 3) {
    if (!Array.isArray(data.order)) return defaultLibraryPins;
    return [
      ...new Set(
        data.order.filter(
          (key) => typeof key === 'string' && validKey.test(key),
        ),
      ),
    ];
  }

  // Earlier versions displayed built-ins first, followed by newest pins.
  // Only v2 allowed the built-ins to be explicitly unpinned.
  if (!data.pins) return defaultLibraryPins;
  const keys = Object.keys(data.pins).filter(
    (key) =>
      validKey.test(key) &&
      Number.isSafeInteger(data.pins[key]) &&
      data.pins[key] > 0,
  );
  const builtIns = defaultLibraryPins.filter(
    (key) => data.version !== 2 || keys.includes(key),
  );
  const custom = keys.filter((key) => !defaultLibraryPins.includes(key));
  return [...builtIns, ...custom.sort((a, b) => data.pins[b] - data.pins[a])];
}

async function writePins(scope, order) {
  const temp = new File(Paths.document, scope.name + '.tmp');
  await temp.write(JSON.stringify({ version: 3, owner: scope.owner, order }));
  try {
    await temp.move(scope.file, { overwrite: true });
  } catch (error) {
    try {
      await temp.delete();
    } catch {}
    throw error;
  }
}

export function loadPinnedCollections(account) {
  return serialize(() => read(pinFile(account)));
}

function updatePins(account, change) {
  return serialize(async () => {
    const scope = pinFile(account);
    if (!scope) throw new Error('Invalid library account');
    const current = await read(scope);
    const next = change(current);
    if (next !== current) await writePins(scope, next);
    return next;
  });
}

export function togglePinInOrder(order, key) {
  if (typeof key !== 'string' || !validKey.test(key))
    throw new Error('Invalid library pin');
  if (order.includes(key)) return order.filter((pin) => pin !== key);

  // Keep any leading built-ins in place without moving manually sorted cards.
  let index = 0;
  if (defaultLibraryPins.includes(key)) {
    if (key === 'downloaded' && order[0] === 'favorites') index = 1;
  } else {
    while (defaultLibraryPins.includes(order[index])) index++;
  }
  return [...order.slice(0, index), key, ...order.slice(index)];
}

export function togglePinnedCollection(account, key) {
  return updatePins(account, (order) => togglePinInOrder(order, key));
}

// A drop adds a card exactly once. Re-read the target by identity in the
// serialized write, since the grid can omit pins that are unavailable offline.
export function insertPin(order, key, beforeKey) {
  if (typeof key !== 'string' || !validKey.test(key))
    throw new Error('Invalid library pin');
  const index = beforeKey == null ? order.length : order.indexOf(beforeKey);
  if (index < 0 || order.includes(key)) return order;
  return [...order.slice(0, index), key, ...order.slice(index)];
}

export function insertPinnedCollection(account, key, beforeKey) {
  return updatePins(account, (order) => insertPin(order, key, beforeKey));
}

export function removePinnedCollection(account, key) {
  return updatePins(account, (order) =>
    order.includes(key) ? order.filter((pin) => pin !== key) : order,
  );
}

// Use identities, not visible indices. Some pins may still be loading or
// unavailable offline, and a removal may have been queued before this move.
export function movePin(order, key, targetKey) {
  const from = order.indexOf(key);
  const to = order.indexOf(targetKey);
  if (from < 0 || to < 0 || from === to) return order;
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, key);
  return next;
}

export function movePinnedCollection(account, key, targetKey) {
  return updatePins(account, (order) => movePin(order, key, targetKey));
}

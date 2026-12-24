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

const validKey = /^(album|artist|playlist)-.+$/;

async function read(scope) {
  if (!scope?.file.exists) return {};
  const text = await scope.file.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return {};
  }
  if (data?.owner !== scope.owner || !data.pins) return {};
  return Object.fromEntries(
    Object.entries(data.pins).filter(
      ([key, time]) =>
        validKey.test(key) && Number.isSafeInteger(time) && time > 0,
    ),
  );
}

async function writePins(scope, pins) {
  const temp = new File(Paths.document, scope.name + '.tmp');
  await temp.write(JSON.stringify({ owner: scope.owner, pins }));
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

export function togglePinnedCollection(account, key) {
  return serialize(async () => {
    const scope = pinFile(account);
    if (!scope || !validKey.test(key)) throw new Error('Invalid library pin');
    const pins = await read(scope);
    if (pins[key]) {
      delete pins[key];
    } else {
      // Preserve tap order even within one millisecond or after a clock change.
      pins[key] = Object.values(pins).reduce(
        (next, time) => Math.max(next, time + 1),
        Date.now(),
      );
    }
    await writePins(scope, pins);
    return pins;
  });
}

export function removePinnedCollection(account, key) {
  return serialize(async () => {
    const scope = pinFile(account);
    if (!scope || !validKey.test(key)) return {};
    const pins = await read(scope);
    if (!pins[key]) return pins;
    delete pins[key];
    await writePins(scope, pins);
    return pins;
  });
}

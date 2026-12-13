import * as SecureStore from 'expo-secure-store';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { jwtClaims } from '../../offline/session';
import { parseServerOrigin } from './serverOrigin';

const KEY = 'puuk_auth_session_v1';
const OPTIONS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
const MAX_PENDING = 6;
const TIMEOUT_MS = 5000;
let edits = Promise.resolve();
const running = new Map();

function proofClaims(proof) {
  if (typeof proof !== 'string' || proof.length > 512) return null;
  const claims = jwtClaims(proof);
  return claims?.aud === 'puuk-logout' && claims.scope === 'logout' &&
    typeof claims.jti === 'string' && claims.jti.length && claims.sub == null &&
    Number.isSafeInteger(claims.exp) && claims.exp * 1000 > Date.now() ? claims : null;
}

function matchesSession(proof, token) {
  const grant = proofClaims(proof);
  if (!grant) return false;
  const access = jwtClaims(token);
  if (access?.exp !== grant.exp || access.sub == null || access.scope != null || access.aud != null) return false;
  // Match brain.auth._access_identity for tokens issued before jti was added.
  const id = access.jti || 'legacy-' + bytesToHex(sha256(utf8ToBytes(token.slice(0, token.lastIndexOf('.')))));
  return id === grant.jti;
}

export function logoutProof(response, token) {
  const proof = response.headers?.get?.('X-Puuk-Logout-Token');
  return matchesSession(proof, token) ? proof : null;
}

export function pendingLogout(session) {
  const origin = session?.owner?.origin;
  if (!origin || parseServerOrigin(origin) !== origin || !matchesSession(session.logoutProof, session.token)) return null;
  return { origin, proof: session.logoutProof };
}

const same = (a, b) => a.origin === b.origin && a.proof === b.proof;
export const readSessionRecord = () => SecureStore.getItemAsync(KEY, OPTIONS);

// The revoked marker and its pending proof must survive a restart together.
// Serialize only Keychain edits. Always merge against the latest record so a
// delayed response for a previous account cannot overwrite a subsequent login.
function editRecord(replacement, edit) {
  const operation = edits.then(async () => {
    const raw = await readSessionRecord();
    let record;
    try { record = raw ? JSON.parse(raw) : null; } catch { record = null; }
    const items = Array.isArray(record?.pendingLogouts) ? record.pendingLogouts : [];
    const live = items.filter(item => proofClaims(item?.proof) && item.origin &&
      parseServerOrigin(item.origin) === item.origin).slice(0, MAX_PENDING);
    const pending = edit(live);
    if (replacement || pending.length !== items.length) {
      const updated = { ...(replacement || record), pendingLogouts: pending.length ? pending : undefined };
      await SecureStore.setItemAsync(KEY, JSON.stringify(updated), OPTIONS);
    }
    return pending;
  });
  edits = operation.catch(() => {});
  return operation;
}

export async function saveSessionRecord(session, request = null) {
  const pending = await editRecord(session, items => {
    if (!request || items.length >= MAX_PENDING || items.some(item => same(item, request))) return items;
    return [...items, request];
  });
  return request && pending.some(item => same(item, request));
}

async function postLogout(origin, token) {
  const controller = new AbortController();
  let timer;
  try {
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(null); }, TIMEOUT_MS);
    });
    const url = origin + '/api/auth/logout';
    const response = await Promise.race([fetch(url, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token },
      redirect: 'error', credentials: 'omit', signal: controller.signal,
    }), deadline]);
    if (response?.redirected || (response?.url && response.url !== url)) return 'unconfirmed';
    if (response?.status === 204) return 'revoked';
    if ([400, 401, 403, 404, 405].includes(response?.status)) return 'unconfirmed';
    return 'pending';
  } catch {
    return 'pending';
  } finally {
    clearTimeout(timer);
  }
}

async function sendPending(request, retry = false) {
  const { origin, proof } = request;
  const key = origin + '|' + proof;
  const previous = running.get(key);
  if (previous) {
    const result = await previous;
    // Connectivity may return while the offline attempt is still timing out.
    if (!retry || result !== 'pending') return result;
    return sendPending(request);
  }
  const job = postLogout(origin, proof).then(async result => {
    if (result !== 'pending') {
      await editRecord(null, items => items.filter(item => !same(item, request))).catch(() => {});
    }
    return result;
  }).finally(() => running.delete(key));
  running.set(key, job);
  return job;
}

export async function revokeServerSession(session, request, queued) {
  if (request) {
    const result = await sendPending(request);
    return result === 'pending' && !queued ? 'unconfirmed' : result;
  }
  // Old sessions may have no proof. Try the confirmed owner once and never
  // put an access token in the queue.
  const origin = session.owner?.origin;
  if (!origin || parseServerOrigin(origin) !== origin) return 'unconfirmed';
  return await postLogout(origin, session.token) === 'revoked' ? 'revoked' : 'unconfirmed';
}

export async function retryPendingLogouts() {
  const entries = await editRecord(null, items => items).catch(() => []);
  await Promise.all(entries.map(item => sendPending(item, true)));
}

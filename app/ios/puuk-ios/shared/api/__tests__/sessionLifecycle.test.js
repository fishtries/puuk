import * as SecureStore from 'expo-secure-store';
import {
  restoreLocalSession,
  verifySession,
  checkAuth,
  setAuthToken,
  setSavedUser,
  getSavedUser,
  getCachedAuthToken,
  loginWithCode,
  loginWithPassword,
  setServerUrl,
  logout,
  addAuthListener,
  SERVER_URL,
} from '../api';
import { retryPendingLogouts } from '../sessionRevocation';
import { getOfflineSession, jwtExpiry } from '../../../offline/session';

const mockStore = new Map();
const jwt = (id) => `header.${Buffer.from(JSON.stringify({ sub: String(id), exp: Date.now() / 1000 + 60 })).toString('base64url')}.signature`;

jest.mock('../../../offline/session', () => {
  const actual = jest.requireActual('../../../offline/session');
  let session;
  return {
    ...actual,
    createOfflineId: jest.fn(() => 'activation'),
    persistOfflineActivation: jest.fn(async () => {}),
    revokeOfflineActivation: jest.fn(async () => {}),
    getOfflineSession: () => session || null,
    closeOfflineSession: () => { const previous = session; session = null; return previous; },
    openOfflineSession: jest.fn(async (value, _expiry, current) => {
      if (!current()) return false;
      session = value;
      return true;
    }),
  };
});
jest.mock('../../../offline', () => ({ reconcileTransfers: jest.fn(async () => {}) }));
jest.mock('../../../offline/storage', () => ({ prepareOfflineStorage: jest.fn().mockResolvedValue(true) }));

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key) => mockStore.get(key) || null),
  setItemAsync: jest.fn(async (key, val) => {
    mockStore.set(key, String(val));
  }),
  deleteItemAsync: jest.fn(async (key) => {
    mockStore.delete(key);
  }),
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
}));

describe('Session Lifecycle & Decoupled Launch', () => {
  const originalFetch = global.fetch;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockStore.clear();
    global.fetch = jest.fn(async () => ({ status: 204 }));
    await logout();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('Сохранённая сессия открывает интерфейс, пока /api/auth/me ещё не завершён', async () => {
    const token = jwt(42);
    mockStore.set('puuk_auth_session_v1', JSON.stringify({
      token, user: { id: 42, username: 'tester' },
      owner: { origin: SERVER_URL, userId: '42' }, activationId: 'existing',
    }));

    // 2. Локальное восстановление сессии возвращает пользователя и токен мгновенно без сети
    global.fetch = jest.fn();
    const localSession = await restoreLocalSession();

    expect(localSession.hasToken).toBe(true);
    expect(localSession.hasUser).toBe(true);
    expect(localSession.user).toEqual({ id: 42, username: 'tester' });
    expect(localSession.token).toBe(token);
    // Сеть ещё не вызывалась!
    expect(global.fetch).not.toHaveBeenCalled();

    // 3. Запускаем фоновую проверку сессии с задержкой ответа от сервера
    let resolveServerResponse;
    const serverPromise = new Promise((resolve) => {
      resolveServerResponse = resolve;
    });

    global.fetch = jest.fn().mockImplementation(() => serverPromise);

    const backgroundVerification = verifySession();
    while (!global.fetch.mock.calls.length) await Promise.resolve();

    // Интерфейс уже работает с локальным пользователем, пока запрос висит в фоне
    expect(localSession.user.username).toBe('tester');
    expect(global.fetch).toHaveBeenCalledTimes(1);

    // Завершаем сетевой запрос
    resolveServerResponse({
      ok: true,
      status: 200,
      json: async () => ({ id: 42, username: 'tester_updated' }),
    });

    const verifyResult = await backgroundVerification;
    expect(verifyResult.success).toBe(true);
    expect(verifyResult.user.username).toBe('tester_updated');
    expect(await getSavedUser()).toEqual({
      id: 42,
      username: 'tester_updated',
    });
  });

  test('Сетевая ошибка и 5xx не разлогинивают пользователя', async () => {
    await setAuthToken('valid-token');
    await setSavedUser({ id: 10, username: 'offline_user' });

    // Слушатель смены авторизации
    const authListener = jest.fn();
    const unsub = addAuthListener(authListener);

    // 1. Сетевая ошибка (Failed to fetch)
    global.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch'));

    const netResult = await verifySession();
    expect(netResult.success).toBe(false);
    expect(netResult.isNetwork).toBe(true);
    // Токен и пользователь не сброшены
    expect(getCachedAuthToken()).toBe('valid-token');
    expect(await getSavedUser()).toEqual({ id: 10, username: 'offline_user' });
    expect(authListener).not.toHaveBeenCalledWith(null);

    // 2. Ошибка сервера 500
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
    });

    const serverResult500 = await verifySession();
    expect(serverResult500.success).toBe(false);
    expect(serverResult500.isServer).toBe(true);
    expect(getCachedAuthToken()).toBe('valid-token');
    expect(await getSavedUser()).toEqual({ id: 10, username: 'offline_user' });
    expect(authListener).not.toHaveBeenCalledWith(null);

    // 3. Ошибка сервера 503
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
    });

    const serverResult503 = await verifySession();
    expect(serverResult503.success).toBe(false);
    expect(serverResult503.isServer).toBe(true);
    expect(getCachedAuthToken()).toBe('valid-token');
    expect(await getSavedUser()).toEqual({ id: 10, username: 'offline_user' });
    expect(authListener).not.toHaveBeenCalledWith(null);

    unsub();
  });

  test('401 переводит на вход (сбрасывает сессию и пользователя)', async () => {
    await setAuthToken('expired-token');
    await setSavedUser({ id: 1, username: 'expired_user' });

    const authListener = jest.fn();
    const unsub = addAuthListener(authListener);

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
    });

    const result = await verifySession();
    expect(result.success).toBe(false);
    expect(result.status).toBe(401);
    expect(result.isAuth).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);

    // Токен и пользователь очищены в SecureStore и памяти
    expect(getCachedAuthToken()).toBeNull();
    expect(await getSavedUser()).toBeNull();
    expect(authListener).toHaveBeenCalledWith(null);

    unsub();
  });

  test('Отсутствие токена не запускает проверку сессии', async () => {
    // Сохранённый пользователь без токена
    mockStore.set(
      'puuk_auth_user',
      JSON.stringify({ id: 99, username: 'ghost_user' }),
    );
    global.fetch = jest.fn();

    const localSession = await restoreLocalSession();
    expect(localSession.hasToken).toBe(false);
    expect(localSession.hasUser).toBe(false);
    expect(localSession.user).toBeNull();

    // checkAuth также не вызывает сеть
    const checkAuthResult = await checkAuth();
    expect(checkAuthResult).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('Поздний ответ после logout не возвращает пользователя', async () => {
    await setAuthToken('token-to-logout');
    await setSavedUser({ id: 7, username: 'user_logging_out' });

    let resolveFetch;
    global.fetch = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    // Запускаем фоновую проверку
    const verifyPromise = verifySession();
    while (!resolveFetch) await Promise.resolve();

    // Пользователь нажимает «Выйти» во время фонового запроса
    await logout();
    expect(getCachedAuthToken()).toBeNull();
    expect(await getSavedUser()).toBeNull();

    // Поздний ответ от сервера возвращает 200 OK
    resolveFetch({
      ok: true,
      status: 200,
      json: async () => ({ id: 7, username: 'user_logging_out_fresh' }),
    });

    const result = await verifyPromise;
    // Результат помечен как прерванный / не применён
    expect(result.aborted).toBe(true);
    // Пользователь НЕ восстановился!
    expect(getCachedAuthToken()).toBeNull();
    expect(await getSavedUser()).toBeNull();
  });

  test.each([
    ['нет записи сессии', null],
    ['пользователь вышел', { revoked: true }],
    ['сессия другого сервера', {
      token: jwt(55), user: { id: 55 },
      owner: { origin: 'https://previous.example', userId: '55' }, activationId: 'previous',
    }],
  ])('Старые ключи удаляются без чтения и запросов, если %s', async (_case, session) => {
    if (session) mockStore.set('puuk_auth_session_v1', JSON.stringify(session));
    else mockStore.delete('puuk_auth_session_v1');
    mockStore.set('puuk_auth_token', jwt(55));
    mockStore.set('puuk_auth_user', JSON.stringify({ id: 55, username: 'unbound' }));
    global.fetch = jest.fn();

    expect(await checkAuth()).toBeNull();
    expect(getCachedAuthToken()).toBeNull();
    expect(await getSavedUser()).toBeNull();
    expect(getOfflineSession()).toBeNull();
    expect((await verifySession()).success).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
    for (const key of ['puuk_auth_token', 'puuk_auth_user']) {
      expect(mockStore.has(key)).toBe(false);
      expect(SecureStore.getItemAsync.mock.calls.map(([name]) => name)).not.toContain(key);
    }
  });

  test('checkAuth не возвращает устаревший профиль после выхода во время проверки', async () => {
    mockStore.set('puuk_auth_session_v1', JSON.stringify({
      token: jwt(55), user: { id: 55 },
      owner: { origin: SERVER_URL, userId: '55' }, activationId: 'existing',
    }));
    let finish;
    global.fetch = jest.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ status: 204 });
    const checking = checkAuth();
    while (!finish) await Promise.resolve();
    await logout();
    finish({ status: 200, ok: true, json: async () => ({ id: 55 }) });
    await expect(checking).resolves.toBeNull();
    expect(getCachedAuthToken()).toBeNull();
  });

  test('Раздельное обновление токена и профиля в памяти не создаёт старые ключи', async () => {
    await setAuthToken(jwt(55));
    await setSavedUser({ id: 55 });
    expect(mockStore.has('puuk_auth_token')).toBe(false);
    expect(mockStore.has('puuk_auth_user')).toBe(false);
  });

  test('Ошибка удаления старого токена не разрешает его использовать, очистка повторяется при восстановлении', async () => {
    mockStore.delete('puuk_auth_session_v1');
    mockStore.set('puuk_auth_token', jwt(55));
    mockStore.set('puuk_auth_user', JSON.stringify({ id: 55 }));
    SecureStore.deleteItemAsync.mockRejectedValueOnce(new Error('locked'));
    global.fetch = jest.fn();

    expect(await checkAuth()).toBeNull();
    expect(mockStore.has('puuk_auth_token')).toBe(true);
    expect(mockStore.has('puuk_auth_user')).toBe(false);
    expect(await checkAuth()).toBeNull();
    expect(mockStore.has('puuk_auth_token')).toBe(false);
    expect(getCachedAuthToken()).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('Остатки миграции удаляются, привязанная сессия переживает сбой профиля и повтор', async () => {
    const token = jwt(55);
    const user = { id: 55, username: 'listener' };
    mockStore.set('puuk_auth_session_v1', JSON.stringify({
      token, user, owner: { origin: SERVER_URL, userId: '55' }, activationId: 'existing',
    }));
    mockStore.set('puuk_auth_token', jwt(99));
    mockStore.set('puuk_auth_user', JSON.stringify({ id: 99 }));
    global.fetch = jest.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ...user, username: 'updated' }) });

    expect(await checkAuth()).toEqual(user);
    expect(mockStore.has('puuk_auth_token')).toBe(false);
    expect(mockStore.has('puuk_auth_user')).toBe(false);
    expect(getCachedAuthToken()).toBe(token);
    expect(getOfflineSession().activationId).toBe('existing');
    await expect(verifySession()).resolves.toMatchObject({ success: false, isServer: true });
    await expect(verifySession()).resolves.toMatchObject({ success: true, user: { username: 'updated' } });
    expect(global.fetch).toHaveBeenCalledTimes(3);
    for (const [url, options] of global.fetch.mock.calls) {
      expect(url).toBe(SERVER_URL + '/api/auth/me');
      expect(options.headers.Authorization).toBe('Bearer ' + token);
    }
    expect(JSON.parse(mockStore.get('puuk_auth_session_v1'))).toMatchObject({
      token, activationId: 'existing', user: { username: 'updated' },
    });
  });
});

describe('Server logout and offline retries', () => {
  const key = 'puuk_auth_session_v1';
  const record = () => JSON.parse(mockStore.get(key));
  const originalFetch = global.fetch;
  const origin = 'https://first.example';
  const encoded = claims => 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
  const grant = (jti, exp) => encoded({ aud: 'puuk-logout', scope: 'logout', jti, exp });
  const reply = (proof, data) => ({
    ok: true, status: 200, json: async () => data,
    headers: { get: name => name === 'X-Puuk-Logout-Token' ? proof : null },
  });
  async function login(id = 1, transformProof = proof => proof) {
    const exp = Math.floor(Date.now() / 1000) + 600;
    const jti = 'session-' + id;
    const token = encoded({ sub: String(id), jti, exp });
    const proof = transformProof(grant(jti, exp), jti, exp);
    global.fetch.mockResolvedValueOnce(reply(proof, { access_token: token, user: { id } }));
    await loginWithCode('123456');
    global.fetch.mockClear();
    return { token, proof };
  }

  beforeEach(async () => {
    global.fetch = jest.fn(async () => ({ status: 204 }));
    await logout();
    setServerUrl(origin, { bootstrap: true });
    mockStore.clear();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = originalFetch;
  });

  test('a fresh login removes leftover legacy keys without requiring a restore first', async () => {
    mockStore.set('puuk_auth_token', jwt(99));
    mockStore.set('puuk_auth_user', JSON.stringify({ id: 99 }));
    const { token } = await login();
    expect(record().token).toBe(token);
    expect(mockStore.has('puuk_auth_token')).toBe(false);
    expect(mockStore.has('puuk_auth_user')).toBe(false);
  });

  test('offline exit removes the access token immediately and a cold start sends only the stored proof', async () => {
    const { token, proof } = await login();
    expect(jwtExpiry(proof, 1)).toBe(0);
    global.fetch.mockRejectedValueOnce(new TypeError('offline'));
    const exit = logout();
    expect(getCachedAuthToken()).toBeNull();
    expect(getOfflineSession()).toBeNull();
    await expect(exit).resolves.toBe('pending');
    expect(record()).toEqual({ revoked: true, pendingLogouts: [{ origin, proof }] });
    expect(mockStore.get(key)).not.toContain(token);
    expect((await restoreLocalSession()).hasToken).toBe(false);
    let restart;
    jest.isolateModules(() => { restart = require('../sessionRevocation').retryPendingLogouts; });
    await restart();
    expect(global.fetch).toHaveBeenCalledTimes(2);
    for (const [url, options] of global.fetch.mock.calls) {
      expect(url).toBe(origin + '/api/auth/logout');
      expect(options).toMatchObject({
        method: 'POST', credentials: 'omit', redirect: 'error',
        headers: { Authorization: 'Bearer ' + proof },
      });
    }
    expect(record()).toEqual({ revoked: true });
    await restart();
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('a server change revokes only the old session and a delayed response preserves a new login', async () => {
    const first = await login();
    let finish;
    global.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    let exit;
    setServerUrl('https://second.example', { onSignOut: operation => { exit = operation; } });
    expect(getCachedAuthToken()).toBeNull();
    await restoreLocalSession(); // waits for the serialized local logout
    expect(global.fetch).toHaveBeenCalledWith(origin + '/api/auth/logout',
      expect.objectContaining({ headers: { Authorization: 'Bearer ' + first.proof } }));
    const second = await login(2);
    expect(record().pendingLogouts).toEqual([{ origin, proof: first.proof }]);
    finish({ status: 204 });
    await expect(exit).resolves.toBe('revoked');
    expect(getCachedAuthToken()).toBe(second.token);
    expect(record().token).toBe(second.token);
    expect(record().pendingLogouts).toBeUndefined();
    expect((await restoreLocalSession()).user.id).toBe(2);
  });

  test('timeout is bounded, and connection events during the request trigger a single further attempt', async () => {
    jest.useFakeTimers();
    const { proof } = await login();
    global.fetch.mockImplementationOnce(() => new Promise(() => {}));
    const exit = logout();
    await jest.advanceTimersByTimeAsync(1);
    expect(record()).toEqual({ revoked: true, pendingLogouts: [{ origin, proof }] });
    const retries = [retryPendingLogouts(), retryPendingLogouts()];
    await jest.advanceTimersByTimeAsync(5000);
    expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(true);
    await expect(exit).resolves.toBe('pending');
    await Promise.all(retries);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(record()).toEqual({ revoked: true });
  });

  test.each([
    ['missing', () => null],
    ['other session', (_proof, _id, exp) => grant('other', exp)],
    ['different expiry', (_proof, id, exp) => grant(id, exp + 2)],
    ['wrong purpose', (_proof, jti, exp) => encoded({ jti, exp, sub: '1' })],
  ])('a %s proof falls back to one attempt with the original JWT and is never queued', async (_, transform) => {
    const { token } = await login(1, transform);
    expect(record().logoutProof).toBeNull();
    global.fetch.mockResolvedValueOnce({ status: 503 });
    await expect(logout()).resolves.toBe('unconfirmed');
    await retryPendingLogouts();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer ' + token);
    expect(record()).toEqual({ revoked: true });
  });

  test('the original server can upgrade a legacy JWT to a logout proof via /me', async () => {
    const exp = Math.floor(Date.now() / 1000) + 600;
    const token = encoded({ sub: '42', exp });
    const digest = require('crypto').createHash('sha256').update(token.slice(0, token.lastIndexOf('.'))).digest('hex');
    const proof = grant('legacy-' + digest, exp);
    global.fetch.mockResolvedValueOnce(reply(null, { access_token: token, user: { id: 42 } }));
    await loginWithPassword('listener', 'test');
    global.fetch.mockResolvedValueOnce(reply(proof, { id: 42 }));
    expect((await verifySession()).success).toBe(true);
    expect(record().logoutProof).toBe(proof);
    await expect(logout()).resolves.toBe('revoked');
    expect(global.fetch.mock.lastCall[1].headers.Authorization).toBe('Bearer ' + proof);
  });

  test('permanent refusal removes the grant without claiming success', async () => {
    await login();
    global.fetch.mockResolvedValueOnce({ status: 401 });
    await expect(logout()).resolves.toBe('unconfirmed');
    await retryPendingLogouts();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(record()).toEqual({ revoked: true });
  });

  test('session storage failure reports the error and still attempts remote revocation', async () => {
    const { proof } = await login();
    SecureStore.setItemAsync.mockRejectedValueOnce(new Error('locked'));
    await expect(logout()).rejects.toThrow('locked');
    expect(getCachedAuthToken()).toBeNull();
    expect(getOfflineSession()).toBeNull();
    expect(global.fetch.mock.lastCall[1].headers.Authorization).toBe('Bearer ' + proof);
  });

  test('invalid and expired entries are discarded without sending them', async () => {
    const { token, proof } = await login();
    mockStore.set(key, JSON.stringify({
      ...record(), pendingLogouts: [
        { origin, proof: token }, { origin: 'http://old.example', proof },
        { origin, proof: grant('expired', 1) }, null,
      ],
    }));
    await retryPendingLogouts();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(record().pendingLogouts).toBeUndefined();
    expect(record().token).toBe(token);
    mockStore.set(key, '{');
    global.fetch.mockResolvedValueOnce({ status: 503 });
    await expect(logout()).resolves.toBe('pending');
    expect(record()).toEqual({ revoked: true, pendingLogouts: [{ origin, proof }] });
  });

  test('a full queue does not discard older revocations or promise an unsaved retry', async () => {
    await login();
    const exp = Math.floor(Date.now() / 1000) + 60;
    const pendingLogouts = Array.from({ length: 6 }, (_, index) => ({ origin, proof: grant('old-' + index, exp) }));
    mockStore.set(key, JSON.stringify({ ...record(), pendingLogouts }));
    global.fetch.mockResolvedValueOnce({ status: 503 });
    await expect(logout()).resolves.toBe('unconfirmed');
    expect(record()).toEqual({ revoked: true, pendingLogouts });
  });
});

import { useTranslation } from '../localization/useLanguage';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Image, View, StyleSheet, PixelRatio } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { getOfflineCoverUri } from '../../offline/artwork';
import { subscribeOfflineIndex } from '../../offline/session';
import { getCurrentNetworkPolicy, subscribeNetworkPolicy } from '../../utils/networkPolicy';
import {
  getCachedAuthHeaders,
  authFetch,
  getAuthSessionGeneration,
  addAuthListener,
  addSessionListener,
  SERVER_URL,
} from '../api/api';

const DEFAULT_COVER = require('../../assets/default_cover.jpg');

const styles = StyleSheet.create({
  neutralPlaceholder: {
    backgroundColor: '#2c2c2e',
    justifyContent: 'center',
    alignItems: 'center',
    overflow: 'hidden',
  },
});

/**
 * Проверяет, является ли URI путем к artwork артиста (/api/artists/{id}/artwork).
 */
export const isArtistArtworkUri = (uri) => {
  if (typeof uri !== 'string') return false;
  const trimmed = uri.trim();
  return /\/api\/artists\/[^/?#]+\/artwork(?=[/?#]|$)/.test(trimmed);
};

// Historical cover URLs may contain a previous API host. Only recognized media
// paths are rebased, and credentials are attached after checking the final origin.
function parseCoverUri(rawUri) {
  if (typeof rawUri !== 'string' || !rawUri.trim()) return null;
  const value = rawUri.trim();
  if (value.startsWith('//') || /[\\\s]/.test(value)) return null;
  try {
    const url = new URL(value, SERVER_URL);
    if (!['https:', 'http:', 'file:'].includes(url.protocol) || url.username || url.password) return null;
    if (url.protocol !== 'file:' && /^\/api\/(?:cover\/[^/]+|artists\/[^/]+\/artwork)$/.test(url.pathname)) {
      const rebased = new URL(SERVER_URL);
      rebased.pathname = url.pathname;
      rebased.search = url.search;
      return rebased;
    }
    return url.protocol === 'http:' ? null : url;
  } catch { return null; }
}

let cachedServerUrlForOrigin = null;
let cachedServerOrigin = null;
function getServerOrigin() {
  if (cachedServerUrlForOrigin !== SERVER_URL) {
    cachedServerUrlForOrigin = SERVER_URL;
    try {
      cachedServerOrigin = new URL(SERVER_URL).origin;
    } catch {
      cachedServerOrigin = null;
    }
  }
  return cachedServerOrigin;
}

export const isServerCoverUri = (uri) => {
  const parsed = parseCoverUri(uri);
  return Boolean(parsed && parsed.origin === getServerOrigin());
};

export const isServerMediaUri = isServerCoverUri;

/**
 * Нейтральный плейсхолдер для артистов без artwork (контракт 4.5).
 * Сохраняет переданные размеры и геометрию style.
 */
export function NeutralPlaceholder({
  style,
  testID = 'artist-placeholder',
  accessibilityRole = 'image',
  accessibilityLabel,
  ...rest
}) {
  const translate = useTranslation();
  const flatStyle = StyleSheet.flatten(style) || {};
  const width = flatStyle.width;
  const height = flatStyle.height;
  const dimension =
    typeof width === 'number'
      ? width
      : typeof height === 'number'
      ? height
      : null;
  const iconSize = dimension
    ? Math.max(16, Math.min(64, Math.round(dimension * 0.4)))
    : 32;

  return (
    <View
      style={[styles.neutralPlaceholder, style]}
      testID={testID}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel ?? translate('noArtwork')}
      {...rest}
    >
      <Ionicons name="person" size={iconSize} color="#8e8e93" />
    </View>
  );
}

function formatParsedCoverUri(url, options) {
  url.searchParams.delete('token');
  const version = typeof options === 'object' ? options?.version ?? options?.artwork_version : options;
  if (version != null && version !== '') url.searchParams.set('v', String(version));
  if (url.pathname.startsWith('/api/cover/') && [128, 256, 512, 1024].includes(options?.size)) {
    url.searchParams.set('size', String(options.size));
  }
  return url.toString();
}

export const resolveCoverUri = (rawUri, optionsOrLegacyToken = null, legacyOptions = null) => {
  // Older callers supplied an account token in the second argument.
  const options = legacyOptions ?? (typeof optionsOrLegacyToken === 'string' ? null : optionsOrLegacyToken);
  const url = parseCoverUri(rawUri);
  if (!url) return '';
  return formatParsedCoverUri(url, options);
};

export async function resolveLockScreenCover(rawUri, { offlineOnly = false, signal } = {}) {
  if (signal?.aborted) return undefined;
  const uri = resolveCoverUri(rawUri, { size: 512 });
  if (!uri) return undefined;
  const cached = getOfflineCoverUri(uri);
  // The downloaded file is keyed only by track ID and may predate an edit.
  if (cached && (offlineOnly || isOffline() || !new URL(uri).searchParams.has('v')))
    return cached;
  if (offlineOnly) return uri.startsWith('file:') ? uri : undefined;
  if (!isServerCoverUri(uri)) return uri;
  const url = new URL(uri);
  if (!/^\/api\/cover\/[a-f0-9-]+$/i.test(url.pathname)) return undefined;
  const generation = getAuthSessionGeneration();
  const response = await authFetch(url.pathname + '/ticket', {
    method: 'POST', timeout: 2000, retry: 0, redirect: 'error', cache: 'no-store', signal,
  }).catch(() => null);
  if (signal?.aborted || generation !== getAuthSessionGeneration()) return undefined;
  if (!response?.ok || response.redirected) return cached || undefined;
  const { ticket } = await response.json();
  if (signal?.aborted || generation !== getAuthSessionGeneration() || !ticket || typeof ticket !== 'string') return undefined;
  url.searchParams.set('ct', ticket);
  return url.toString();
}

// The player and queue both prefetch the fullscreen artwork.
export const playerCoverStyle = { width: '100%', height: '100%' };
const playerCoverOptions = { size: coverPreviewSize(playerCoverStyle, PixelRatio.get()) };
const pendingCovers = new Map();
addSessionListener?.(() => pendingCovers.clear());

export const prefetchCover = (rawUri, optionsOrLegacyToken = playerCoverOptions, legacyOptions = null) => {
  const uri = resolveCoverUri(rawUri, optionsOrLegacyToken, legacyOptions);
  if (!uri) return;
  let headers;
  if (isServerCoverUri(uri)) {
    if (getCurrentNetworkPolicy()?.isConnected === false || getOfflineCoverUri(uri)) return;
    headers = getCachedAuthHeaders();
    if (!headers) return;
  }

  // Only share outstanding work. The native loader owns all completed images.
  const generation = getAuthSessionGeneration();
  if (pendingCovers.get(uri)?.generation === generation) return;
  const request = headers ? Image.getSizeWithHeaders(uri, headers) : Image.prefetch(uri);
  if (!request) return;
  const entry = { generation };
  pendingCovers.set(uri, entry);
  const release = () => {
    if (pendingCovers.get(uri) === entry) pendingCovers.delete(uri);
  };
  request.then(release, release);
};

const isOffline = () => getCurrentNetworkPolicy()?.isConnected === false;

function CoverImage({
  source,
  style,
  previewWidth,
  defaultSource = DEFAULT_COVER,
  onError,
  artwork_url,
  artworkUrl,
  artwork_version,
  version,
  type,
  isArtist,
  placeholder,
  placeholderType,
  testID,
  accessibilityRole,
  accessibilityLabel,
  ...props
}) {
  const [hasError, setHasError] = useState(false);
  const [authHeaders, setAuthHeaders] = useState(() => getCachedAuthHeaders());

  useEffect(() => {
    // Заголовки читаются только из памяти; обновляем их при изменении сессии.
    const unsubscribe =
      typeof addAuthListener === 'function'
        ? addAuthListener(() => {
            const next = getCachedAuthHeaders();
            setAuthHeaders((prev) =>
              prev?.Authorization === next?.Authorization ? prev : next,
            );
          })
        : () => {};

    return unsubscribe;
  }, []);

  const hasArtworkProp = artwork_url !== undefined || artworkUrl !== undefined;
  const explicitArtworkUrl = artwork_url !== undefined ? artwork_url : artworkUrl;

  const isArtistContext =
    hasArtworkProp ||
    type === 'artist' ||
    isArtist === true ||
    placeholderType === 'artist' ||
    placeholderType === 'neutral' ||
    placeholder === 'neutral' ||
    Boolean(
      source &&
        typeof source === 'object' &&
        ('artwork_url' in source || 'artworkUrl' in source)
    );

  const rawUri = hasArtworkProp
    ? explicitArtworkUrl
    : typeof source === 'string'
    ? source
    : source?.uri || source?.artwork_url || source?.artworkUrl;

  const effectiveVersion =
    artwork_version !== undefined
      ? artwork_version
      : version !== undefined
      ? version
      : typeof source === 'object' && source !== null
      ? source.artwork_version ?? source.version
      : null;

  const isArtworkPath = Boolean(rawUri && isArtistArtworkUri(rawUri));
  const isArtwork = isArtistContext || isArtworkPath;

  const [coverRevision, setCoverRevision] = useState(0);
  const offline = React.useSyncExternalStore(subscribeNetworkPolicy, isOffline);
  useEffect(() => {
    if (isArtwork || typeof rawUri !== 'string' || !rawUri.includes('/api/cover/')) return;
    return subscribeOfflineIndex(event => {
      if (event.type === 'opened' || event.type === 'closed' ||
          (event.type === 'cover' && rawUri.includes(`/api/cover/${event.trackId}`))) {
        setCoverRevision(value => value + 1);
      }
    });
  }, [isArtwork, rawUri]);

  useEffect(() => {
    if (!offline) setHasError(false);
  }, [offline]);

  const prevUriRef = React.useRef(rawUri);
  const prevVersionRef = React.useRef(effectiveVersion);

  // Сбрасываем флаг ошибки только при реальном изменении URI или версии
  useEffect(() => {
    if (
      prevUriRef.current !== rawUri ||
      prevVersionRef.current !== effectiveVersion
    ) {
      prevUriRef.current = rawUri;
      prevVersionRef.current = effectiveVersion;
      setHasError(false);
    }
  }, [rawUri, effectiveVersion]);

  const density = PixelRatio.get();
  const serverOrigin = getServerOrigin();
  const isDataUri = Boolean(source?.uri?.startsWith('data:image/'));
  const resolvedSource = useMemo(() => {
    if (isDataUri) return { kind: 'data', imageSource: source };
    if (isArtwork && (!rawUri || typeof rawUri !== 'string' || !rawUri.trim())) {
      if (defaultSource && defaultSource !== DEFAULT_COVER) {
        return { kind: 'default-artist', imageSource: defaultSource };
      }
      return { kind: 'placeholder' };
    }
    if (isArtwork && hasError) {
      return { kind: 'placeholder' };
    }
    if (typeof source === 'number') {
      return { kind: 'image', imageSource: source };
    }
    if (rawUri) {
      const parsed = parseCoverUri(rawUri);
      if (parsed) {
        const isServer = parsed.origin === serverOrigin;
        if (isServer) {
          // Offline snapshots reconstruct an unversioned cover URL. A token
          // may still be present even when the server is unreachable.
          if (!isArtwork && (offline || hasError || !authHeaders || !parsed.searchParams.has('v'))) {
            const local = getOfflineCoverUri(parsed.toString());
            if (local) return { kind: 'image', imageSource: { uri: local } };
          }
          if (offline || hasError) return isArtwork ? { kind: 'placeholder' } : { kind: 'image', imageSource: defaultSource };
          if (authHeaders) {
            const resolvedUri = formatParsedCoverUri(parsed, {
              version: effectiveVersion,
              size: coverPreviewSize(style, density, previewWidth),
            });
            return {
              kind: 'image',
              imageSource: {
                uri: resolvedUri,
                headers: authHeaders,
              },
            };
          }
          if (isArtwork) {
            return { kind: 'placeholder' };
          }
          return { kind: 'image', imageSource: defaultSource };
        }
        if (hasError) return { kind: 'image', imageSource: defaultSource };
        const uri = formatParsedCoverUri(parsed, null);
        if (uri) return { kind: 'image', imageSource: { uri } };
      }
    }
    return { kind: 'image', imageSource: defaultSource };
  }, [
    isDataUri,
    offline,
    coverRevision,
    source,
    isArtwork,
    rawUri,
    hasError,
    authHeaders,
    defaultSource,
    effectiveVersion,
    style,
    density,
    previewWidth,
    serverOrigin,
  ]);

  const handleError = useCallback(
    (e) => {
      setHasError(true);
      if (onError) onError(e);
    },
    [onError],
  );

  // In-memory artwork is already decoded by the native image loader.
  if (resolvedSource.kind === 'data') {
    return (
      <Image
        source={resolvedSource.imageSource}
        style={style}
        testID={testID}
        accessibilityRole={accessibilityRole}
        accessibilityLabel={accessibilityLabel}
        onError={onError}
        {...props}
      />
    );
  }

  if (resolvedSource.kind === 'placeholder') {
    return (
      <NeutralPlaceholder
        style={style}
        testID={testID || 'artist-placeholder'}
        accessibilityRole={accessibilityRole || 'image'}
        accessibilityLabel={accessibilityLabel || undefined}
        {...props}
      />
    );
  }

  if (resolvedSource.kind === 'default-artist') {
    return (
      <Image
        source={resolvedSource.imageSource}
        defaultSource={defaultSource}
        style={style}
        testID={testID}
        accessibilityRole={accessibilityRole}
        accessibilityLabel={accessibilityLabel}
        {...props}
      />
    );
  }

  return (
    <Image
      source={resolvedSource.imageSource}
      defaultSource={defaultSource}
      onError={handleError}
      style={style}
      testID={testID}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      {...props}
    />
  );
}

export default React.memo(CoverImage);

export function coverPreviewSize(style, density = 3, previewWidth) {
  const flat = StyleSheet.flatten(style) || {};
  const fallbackWidth = previewWidth > 0 ? previewWidth : 1024;
  const width = typeof flat.width === 'number' ? flat.width : fallbackWidth;
  const height = typeof flat.height === 'number' ? flat.height : width;
  const pixels = Math.max(width, height) * density;
  return [128, 256, 512, 1024].find(size => size >= pixels) || 1024;
}

export { DEFAULT_COVER };

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getCurrentNetworkPolicy, subscribeNetworkPolicy } from '../../utils/networkPolicy';
import { authFetch } from '../api/api';
import { getTrackId } from '../domain/trackAdapter';

const isOnline = () => getCurrentNetworkPolicy()?.isConnected !== false;

function colorKey(track) {
  const id = getTrackId(track);
  return id === null || track.cover_color ? null : JSON.stringify([String(id), track.cover_version]);
}

export default function useTrackCoverColors(current, next, visible) {
  const online = useSyncExternalStore(subscribeNetworkPolicy, isOnline);
  const enabled = visible && online;
  const currentKey = colorKey(current);
  const nextKey = colorKey(next);
  const requests = useRef(new Map());
  const [colors, setColors] = useState({});

  useEffect(() => {
    const active = requests.current;
    return () => {
      for (const controller of active.values()) controller.abort();
      active.clear();
    };
  }, []);

  useEffect(() => {
    const wanted = new Set([currentKey, nextKey].filter(Boolean));
    for (const [key, controller] of requests.current) {
      if (!enabled || !wanted.has(key)) {
        controller.abort();
        requests.current.delete(key);
      }
    }
    for (const key of wanted) {
      if (!enabled || colors[key] || requests.current.has(key)) continue;
      const controller = new AbortController();
      requests.current.set(key, controller);
      const [id] = JSON.parse(key);
      authFetch(`/api/color/${encodeURIComponent(id)}`, { signal: controller.signal })
        .then(response => response?.ok ? response.json() : null)
        .then(data => data?.color || null)
        .catch(() => null)
        .then(color => {
          if (!controller.signal.aborted) setColors(previous => ({ ...previous, [key]: color }));
        });
    }
    setColors(previous => {
      const retained = Object.entries(previous).filter(([key, color]) => wanted.has(key) && (enabled || color));
      return retained.length === Object.keys(previous).length ? previous : Object.fromEntries(retained);
    });
  }, [currentKey, nextKey, enabled, colors]);

  const currentPending = enabled && currentKey !== null && colors[currentKey] === undefined;
  return [current?.cover_color || colors[currentKey], next?.cover_color || colors[nextKey], currentPending];
}

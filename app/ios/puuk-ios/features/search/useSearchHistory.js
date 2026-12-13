import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { markTabTrace } from '../../shared/diagnostics/tabTrace';
import * as Storage from './historyStorage';
import { getAuthSessionGeneration, SERVER_URL } from '../../shared/api/api';
import { getCacheKey } from '../../shared/api/apiCache';
import { getTrackId } from '../../shared/domain/trackAdapter';

const key = 'search-history';
const empty = { queries: [], findings: [] };
const maxEntries = 5;
const queryKey = (text) => text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const emptyHistory = {
  history: empty,
  isRestoring: false,
  save: () => {},
  clear: async () => false,
};
const SearchHistory = createContext(emptyHistory);

export const useSearchHistory = () => useContext(SearchHistory);

export function findingKey({ type, item }) {
  const id = type === 'track' ? getTrackId(item) : type === 'artist' ? item.artist_id ?? item.id : item.id;
  return `${type}-${id}`;
}

function putFirst(items, entry, identity) {
  return [entry, ...items.filter((item) => identity(item) !== identity(entry))].slice(0, maxEntries);
}

function readHistory(stored) {
  return {
    queries: Array.isArray(stored?.queries)
      ? stored.queries.filter((text) => typeof text === 'string').slice(0, maxEntries)
      : [],
    findings: Array.isArray(stored?.findings)
      ? stored.findings.filter((entry) => entry?.item).slice(0, maxEntries)
      : [],
  };
}

export function SearchHistoryProvider({ userId, serverUrl, children }) {
  const storageKey = getCacheKey(key, serverUrl, userId);
  return (
    <HistoryForAccount key={storageKey} storageKey={storageKey} userId={userId} serverUrl={serverUrl}>
      {children}
    </HistoryForAccount>
  );
}

function HistoryForAccount({ storageKey, userId, serverUrl, children }) {
  const [history, setHistory] = useState(null);
  const snapshot = useRef(empty);
  const pending = useRef(Promise.resolve());
  const lifecycle = useRef(null);
  const generation = useRef(getAuthSessionGeneration?.());

  useEffect(() => {
    if (userId == null) return;
    const controller = new AbortController();
    lifecycle.current = controller;
    markTabTrace('search-history-read');
    pending.current = Storage.getItemAsync(storageKey).then((cached) => {
      if (controller.signal.aborted || generation.current !== getAuthSessionGeneration?.()) return;
      snapshot.current = readHistory(JSON.parse(cached));
      markTabTrace('search-history-restored');
      setHistory(snapshot.current);
    }).catch(() => {
      if (!controller.signal.aborted) {
        snapshot.current = empty;
        setHistory(empty);
      }
    });
    return () => controller.abort();
  }, [userId, storageKey]);

  function updateHistory(update) {
    const signal = lifecycle.current?.signal;
    const active = () => userId != null && signal && !signal.aborted &&
      SERVER_URL === serverUrl && generation.current === getAuthSessionGeneration?.();
    const operation = pending.current.then(async () => {
      if (!active()) return false;
      const updatedSnapshot = update(snapshot.current);
      await Storage.setItemAsync(storageKey, JSON.stringify(updatedSnapshot));
      if (active()) {
        snapshot.current = updatedSnapshot;
        setHistory(updatedSnapshot);
      }
      return true;
    }).catch(() => false);
    pending.current = operation;
    return operation;
  }

  function save(query, finding) {
    const text = query.trim();
    if (!text && !finding) return;
    void updateHistory((previous) => ({
      queries: text ? putFirst(previous.queries, text, queryKey) : previous.queries,
      findings: finding ? putFirst(previous.findings, finding, findingKey) : previous.findings,
    }));
  }

  const isRestoring = userId != null && history === null;
  return (
    <SearchHistory.Provider value={{
      history: history ?? empty,
      isRestoring,
      save,
      clear: (section) => updateHistory((previous) => ({ ...previous, [section]: [] })),
    }}>
      {children}
    </SearchHistory.Provider>
  );
}

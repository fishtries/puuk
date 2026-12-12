import { useEffect, useMemo, useRef, useState } from 'react';
import { getTrackAuroraHint } from '../../shared/api/genreMixes';
import { getTrackId } from '../../shared/domain/trackAdapter';
import { useLanguage } from '../../shared/localization/useLanguage';
import { createTrackMoodResolver } from './homeMoods';

export default function useTrackMood(track, catalog, account, visible, offline) {
  const language = useLanguage();
  const resolve = useMemo(() => createTrackMoodResolver(catalog, language), [catalog, language]);
  const local = resolve(track);
  const id = getTrackId(track);
  const key = id != null && account != null
    ? JSON.stringify([account, String(id), track.audio_revision])
    : null;
  const [hint, setHint] = useState(null);
  const previous = useRef(null);
  const pending = !local && key !== null && hint?.key !== key && !offline;

  useEffect(() => {
    if (!pending || !visible) return;
    const controller = new AbortController();
    getTrackAuroraHint(id, controller.signal).catch(() => null).then(data => {
      if (!controller.signal.aborted) setHint({ key, data });
    });
    return () => controller.abort();
  }, [pending, visible, key, id]);

  // Keep the last surface during a lookup so a skip blends directly into the
  // next track, even when the previous request has not finished yet.
  const mood = local ?? (pending && previous.current?.account === account
    ? previous.current.mood
    : hint?.key === key ? resolve(hint.data) : null);
  useEffect(() => {
    previous.current = { account, mood };
  }, [account, mood]);
  return mood;
}

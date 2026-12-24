import { useEffect, useRef } from 'react';
import { all } from '../preview/catalog';
import { sketch } from '../preview/audio';
import { usePreviewPlayer } from '../preview/usePreviewPlayer';
import PrepareWorker from './prepare.worker?worker&inline';

export function useDesktopPlayer() {
  const clips = useRef(new Map());
  useEffect(() => {
    // Some browsers disable blob workers on file://. The regular preview
    // synthesizer can still serve the first request for any missing clip.
    let worker;
    try {
      worker = new PrepareWorker();
    } catch {
      return;
    }
    worker.onmessage = ({ data: { id, file } }) => clips.current.set(id, file);
    worker.postMessage(all);
    return () => worker.terminate();
  }, []);
  return usePreviewPlayer((id) => {
    const file = clips.current.get(id);
    return file ? URL.createObjectURL(file) : sketch(id);
  });
}

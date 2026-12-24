// Only the nine local sketches are rendered here. Posting a Blob lets the
// player's existing URL lifetime and native seeking work without file I/O.
import { renderSketch } from '../preview/audio';

self.onmessage = ({ data: ids }) => {
  for (const id of ids) self.postMessage({ id, file: renderSketch(id) });
  self.close();
};

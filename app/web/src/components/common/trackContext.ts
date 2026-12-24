import { createContext, useContext } from 'react';
import type { Track } from '../../types/track';
export interface TrackNavigation {
  onArtist?: (track: Pick<Track, 'artist' | 'artists'>) => void;
  onAlbum?: (track: Track) => void;
}
export const CardContext = createContext<
  TrackNavigation & { favorites?: Set<string>; addToPlaylist?: (track: Track) => void }
>({});
export function useTrackNavigation() {
  return useContext(CardContext);
}
export function useTrackFavorites() {
  return useContext(CardContext).favorites;
}

import { create } from 'zustand';
import { Track } from '../types/track';

export type TagEditorTab = 'tags' | 'cover' | 'lyrics' | 'specs' | 'replace';

export interface TagEditorStoreState {
  isOpen: boolean;
  track: Track | null;
  initialTab: TagEditorTab;
  openTagEditor: (track: Track, initialTab?: TagEditorTab) => void;
  closeTagEditor: () => void;
}

export const useTagEditorStore = create<TagEditorStoreState>((set) => ({
  isOpen: false,
  track: null,
  initialTab: 'tags',
  openTagEditor: (track: Track, initialTab: TagEditorTab = 'tags') => set({ isOpen: true, track, initialTab }),
  closeTagEditor: () => set({ isOpen: false, track: null, initialTab: 'tags' }),
}));

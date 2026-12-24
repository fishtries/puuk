import { Track, LyricsLine } from './track';

export type PlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error';
export type RepeatMode = 'off' | 'all' | 'one';
export type ActiveView = 'home' | 'search' | 'library';
export type RightPanelTab = 'lyrics' | 'queue';

export interface AudioEngineEventMap {
  timeupdate: { currentTime: number; duration: number };
  statuschange: { status: PlaybackStatus };
  ended: void;
  error: { message: string };
  analyserdata: { frequencyData: Uint8Array };
}

export interface PlayerStoreState {
  // Playback
  currentTrack: Track | null;
  status: PlaybackStatus;
  currentTime: number;
  duration: number;
  volume: number;
  playbackRate: number;
  sourceKey: string | null;
  isMuted: boolean;
  repeatMode: RepeatMode;
  isShuffled: boolean;
  isWaveActive: boolean;
  autoplayAfterQueue: boolean;
  isWaveLoading: boolean;
  isLoudnessNormalizationEnabled: boolean;

  // Layout & Overlays
  activeView: ActiveView;
  isRightPanelOpen: boolean;
  rightPanelTab: RightPanelTab;
  isTrackInfoOpen: boolean;
  isFullscreen: boolean;
  isDebugOpen: boolean;
  isLoginOpen: boolean;
  accentColor: string;

  // Queue & History
  queue: Track[];
  history: Track[];
  recentlyPlayed: Track[];
  isHistoryLoading: boolean;
  currentTrackIndex: number;
  wavePlayedIds: string[];
  likesById: Record<string, boolean>;

  // Lyrics
  lyrics: LyricsLine[];
  isLyricsLoading: boolean;
  rawLyricsText: string;

  // Actions
  playTrack: (track: Track, queue?: Track[], source?: 'collection' | 'search' | 'wave', atIndex?: number, sourceKey?: string) => Promise<void>;
  togglePlay: () => void;
  pause: () => void;
  resume: () => void;
  seek: (seconds: number) => void;
  setVolume: (volume: number) => void;
  setPlaybackRate: (rate: number) => void;
  toggleMute: () => void;
  nextTrack: () => void;
  previousTrack: () => void;
  setRepeatMode: (mode: RepeatMode) => void;
  toggleShuffle: () => void;
  startWave: () => Promise<boolean>;
  toggleWave: () => Promise<boolean>;
  enqueueNext: (track: Track) => void;
  addToQueue: (track: Track) => void;
  removeFromQueue: (index: number) => void;
  moveQueueTrack: (from: number, to: number) => void;
  purgeTrackFromQueue: (trackId: string) => void;
  clearQueue: () => void;
  setActiveView: (view: ActiveView) => void;
  setIsRightPanelOpen: (isOpen: boolean) => void;
  toggleRightPanel: (tab?: RightPanelTab) => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  setIsTrackInfoOpen: (isOpen: boolean) => void;
  toggleTrackInfo: () => void;
  setIsFullscreen: (isOpen: boolean) => void;
  setIsDebugOpen: (isOpen: boolean) => void;
  setIsLoginOpen: (isOpen: boolean) => void;
  fetchLyrics: (trackId: string, force?: boolean) => Promise<void>;
  updateTime: (currentTime: number, duration: number) => void;
  setStatus: (status: PlaybackStatus) => void;
  toggleLike: (trackId: string, liked?: boolean, track?: Track) => Promise<void>;
  recordHistory: (track: Track) => void;
  loadHistory: () => Promise<void>;
  resetUserData: () => void;
  updateTrackInStore: (trackId: string, updatedTrack: Partial<Track>) => void;
  replaceTrackInStore: (trackId: string, updatedTrack: Track) => void;
  toggleLoudnessNormalization: () => void;
  setLoudnessNormalizationEnabled: (enabled: boolean) => void;
  refreshTrackLoudness: (trackId: string) => Promise<void>;
}

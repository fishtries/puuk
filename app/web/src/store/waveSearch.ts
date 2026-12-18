import type { Track } from '../types/track';
import { fetchWaveQueue } from '../api/wave';
import { buildWaveExclusions, WAVE_BATCH_SIZE, WAVE_MAX_SESSION_HISTORY } from './waveQueue';

// Deliberately separate from the queue prefetch: a speculative restart never
// changes the order, marks a track heard or cancels a normal Next request.
export class WaveSearch {
  probes: string[] = [];
  private id = '';
  private finishes = 0;
  private selection?: { trackId: string; opening: boolean; heard: boolean; reported: boolean };
  private preview?: { controller: AbortController; until: number; tracks?: Track[] };

  reset() {
    this.clearPreview();
    this.selection = undefined;
    this.id = '';
    this.finishes = 0;
    this.probes = [];
  }

  select(trackId: string, opening: boolean) {
    this.clearPreview();
    if (opening) {
      if (this.finishes >= 3) this.reset();
      this.id ||= globalThis.crypto?.randomUUID?.() ?? `web-${Date.now()}-${Math.random()}`;
      this.finishes = 0;
    }
    this.selection = { trackId, opening, heard: false, reported: false };
  }

  heard(track: Track, queue: Track[], playedIds: string[]) {
    const current = this.selection;
    if (!current || current.heard || current.trackId !== track.id || current.reported) return;
    current.heard = true;
    if (!current.opening) return;
    this.probes = [...this.probes, track.id].slice(-WAVE_MAX_SESSION_HISTORY);
    if (track.wave_trace?.source !== 'group' || track.wave_trace.allow_preview === false) return;
    const controller = new AbortController();
    const preview = this.preview = { controller, until: Date.now() + 30000 };
    const timeout = setTimeout(() => controller.abort(), 3500);
    void fetchWaveQueue({
      ...buildWaveExclusions(track, queue, playedIds), signal: controller.signal,
      previousTrackId: track.id, mode: 'start', probes: this.probes, preview: true,
      limit: WAVE_BATCH_SIZE,
    }).then(tracks => {
      if (this.preview === preview && tracks?.length) this.preview.tracks = tracks;
    }).catch(() => {}).finally(() => clearTimeout(timeout));
  }

  private clearPreview() {
    this.preview?.controller.abort();
    this.preview = undefined;
  }

  takePreview() {
    const ready = this.preview;
    this.clearPreview();
    return ready && Date.now() < ready.until ? ready.tracks : undefined;
  }

  outcome(trackId: string, event: 'finish' | 'skip', restart = false) {
    const current = this.selection;
    if (!this.id || current?.trackId !== trackId || current.reported || (restart && !current.heard)) return;
    current.reported = true;
    if (this.finishes < 3) {
      this.finishes = event === 'finish' ? this.finishes + 1 : 0;
      if (this.finishes === 3) this.probes = [];
    }
    this.clearPreview();
    return { wave_search_id: this.id, wave_opening: current.opening && current.heard, wave_restarted: restart };
  }
}

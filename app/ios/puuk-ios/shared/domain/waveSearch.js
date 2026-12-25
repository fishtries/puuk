const remember = (ids, ...tracks) => [...new Set([...ids, ...tracks])].slice(-100);

// Probes include the current opening for the *next* launch. Its own queue
// should avoid only the music already passed over during this search.
export class WaveSearch {
  probes = [];
  dismissed = [];
  earlySkip = null;
  finishes = 0;
  settled = false;
  id = null;
  preview = null;

  clearPreview() {
    this.preview?.controller.abort();
    this.preview = null;
  }

  reset() {
    this.clearPreview();
    this.probes = [];
    this.dismissed = [];
    this.earlySkip = null;
    this.finishes = 0;
    this.settled = false;
    this.id = null;
  }

  restartProbes(current) {
    if (current?.context !== 'wave' || !current.recommended || !current.play)
      return this.probes;
    return remember(this.probes, current.trackId);
  }

  skip(episode) {
    const previous = this.earlySkip;
    this.earlySkip = null;
    if (!episode?.play || episode.context !== 'wave' || !episode.recommended || episode.finished ||
        !(episode.listenSeconds > 0 && episode.listenSeconds < 30 &&
          episode.listenSeconds * 2 < episode.duration)) return;
    this.earlySkip = episode.trackId;
    if (previous && previous !== episode.trackId) {
      this.dismissed = remember(this.dismissed, previous, episode.trackId);
      this.probes = remember(this.probes, previous, episode.trackId);
    }
  }

  select(previous, episode, opening) {
    this.clearPreview();
    if (previous && !previous.finished) {
      if (previous.waveSearchId) previous.waveRestarted = opening;
      this.finishes = 0;
    }
    if (episode.context !== 'wave') {
      this.reset();
      return;
    }
    if (opening) {
      const dismissed = this.restartProbes(previous);
      if (this.settled) this.reset();
      this.earlySkip = null;
      this.dismissed = dismissed;
      this.probes = dismissed;
      this.id ??= 'ios-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
      this.finishes = 0;
    }
    if (this.id) {
      episode.waveSearchId = this.id;
      episode.waveOpening = opening;
    }
  }

  heard(episode, prepare) {
    if (!episode.waveOpening || episode.waveSearchId !== this.id || episode.heard) return;
    episode.heard = true;
    this.probes = remember(this.probes, episode.trackId);
    if (!prepare) return;
    const controller = new AbortController();
    const preview = { controller, track: episode.trackId, until: Date.now() + 30000 };
    this.preview = preview;
    prepare(this.probes, controller.signal).then(tracks => {
      if (this.preview === preview && Array.isArray(tracks)) preview.tracks = tracks;
    }).catch(() => {}); // A regular start is always available.
  }

  finish(episode) {
    this.earlySkip = null;
    // A restored queue can have no search ID. Still expire its local skips.
    if (episode.context === 'wave' && (episode.waveSearchId ?? null) === this.id && !episode.finished) {
      this.finishes++;
      if (this.finishes === 3) {
        this.settled = true;
        this.probes = [];
        this.dismissed = [];
        this.clearPreview();
      }
    }
  }

  takePreview(currentId) {
    const preview = this.preview;
    this.clearPreview();
    return preview && preview.track === String(currentId) && Date.now() < preview.until
      ? preview.tracks : null;
  }
}

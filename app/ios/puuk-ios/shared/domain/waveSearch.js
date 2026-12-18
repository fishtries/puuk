// A search spans repeated launches, including launches won by local playback.
// Normal queue navigation shares its outcome counter but adds no new probes.
export class WaveSearch {
  probes = [];
  finishes = 0;
  id = null;
  preview = null;

  clearPreview() {
    this.preview?.controller.abort();
    this.preview = null;
  }

  reset() {
    this.clearPreview();
    this.probes = [];
    this.finishes = 0;
    this.id = null;
  }

  select(previous, episode, opening) {
    this.clearPreview();
    if (previous?.waveSearchId && !previous.finished) {
      previous.waveRestarted = opening;
      if (this.finishes < 3) this.finishes = 0;
    }
    if (episode.context !== 'wave') {
      this.reset();
      return;
    }
    if (opening) {
      if (this.finishes >= 3) this.reset();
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
    this.probes = [...this.probes, episode.trackId].slice(-100);
    if (!prepare) return;
    const controller = new AbortController();
    const preview = { controller, track: episode.trackId, until: Date.now() + 30000 };
    this.preview = preview;
    prepare(this.probes, controller.signal).then(tracks => {
      if (this.preview === preview && Array.isArray(tracks)) preview.tracks = tracks;
    }).catch(() => {}); // A regular start is always available.
  }

  finish(episode) {
    if (episode.waveSearchId === this.id && this.id && !episode.finished) {
      this.finishes++;
      if (this.finishes === 3) {
        this.probes = [];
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

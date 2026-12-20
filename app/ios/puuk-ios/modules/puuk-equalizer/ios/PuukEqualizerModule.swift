import AVFoundation
import ExpoAudio
import ExpoModulesCore

public final class PuukEqualizerModule: Module {
  // Bound how long playback waits for asset track loading before falling back to
  // normal start (the tap still installs safely once tracks arrive).
  private static let preparationTimeoutNanoseconds: UInt64 = 2_500_000_000

  private struct ClearedItem {
    let completions: [() -> Void]
    let item: AVPlayerItem?
    let installed: AVAudioMix?
  }

  private let mix = PUEqualizerMix()
  private let stateLock = NSLock()
  private weak var audioPlayer: AudioPlayer?
  private weak var avPlayer: AVPlayer?
  private weak var item: AVPlayerItem?
  private weak var preparedItem: AVPlayerItem?
  private var observation: NSKeyValueObservation?
  private var load: Task<Void, Never>?
  private var loadTimeout: Task<Void, Never>?
  private var loadToken: UUID?
  private var pendingCompletions: [() -> Void] = []
  private var installed: AVAudioMix?
  private var equalizerActive = false
  private var reverbPercent = 0
  private var unavailable = false

  private var activeLocked: Bool { equalizerActive || reverbPercent > 0 }

  public func definition() -> ModuleDefinition {
    Name("PuukEqualizer")
    Events("availability")
    AsyncFunction("isUnavailable") {
      self.readUnavailable()
    }
    Function("bind") { (audio: AudioPlayer) in
      self.bindPlayer(audio)
    }
    Function("configure") { (gains: [Int]) in
      guard gains.count == 7 else { return }
      self.mix.update(gains: gains.map { NSNumber(value: $0) })
      self.updateActivation(equalizer: gains.contains { $0 != 0 })
    }
    Function("setReverb") { (percent: Int) in
      let clamped = min(100, max(0, percent))
      self.mix.update(reverbPercent: clamped)
      self.updateActivation(reverb: clamped)
    }
    Function("configureReverb") { (roomSize: Int, decayTenths: Int, brightness: Int, preDelayMs: Int) in
      self.mix.update(roomSize: roomSize, decayTenths: decayTenths,
                      brightness: brightness, preDelayMs: preDelayMs)
    }
    Function("unbind") {
      self.bindPlayer(nil)
    }
    OnDestroy {
      self.bindPlayer(nil)
    }
  }

  private func readUnavailable() -> Bool {
    stateLock.lock(); defer { stateLock.unlock() }
    return unavailable
  }

  private func bindPlayer(_ next: AudioPlayer?) {
    stateLock.lock()
    let nextAVPlayer = next?.ref
    if audioPlayer === next && avPlayer === nextAVPlayer && next != nil {
      stateLock.unlock()
      return
    }
    let previousPlayer = audioPlayer
    observation = nil
    let cleared = clearItemLocked()
    audioPlayer = next
    avPlayer = nextAVPlayer
    let currentItem = nextAVPlayer?.currentItem
    if let nextAVPlayer {
      observation = nextAVPlayer.observe(\.currentItem, options: [.new]) { [weak self] observed, _ in
        self?.handleObservedItem(observed)
      }
    }
    stateLock.unlock()

    if let previousPlayer, previousPlayer !== next {
      previousPlayer.puukSetAudioMixHooks(onReplace: nil, prepareForPlayback: nil)
    }
    if let detachedItem = cleared.item, let detachedInstalled = cleared.installed {
      if let previousPlayer {
        _ = previousPlayer.puukInstallAudioMix(nil, on: detachedItem, onlyIfMatching: detachedInstalled)
      }
      if detachedItem.audioMix === detachedInstalled {
        detachedItem.audioMix = nil
      }
    }
    cleared.completions.forEach { $0() }

    if let next {
      next.puukSetAudioMixHooks(
        onReplace: { [weak self] replacedItem in
          self?.handleItemChange(replacedItem)
        },
        prepareForPlayback: { [weak self] targetItem, completion in
          self?.prepareItemForPlayback(targetItem, completion: completion) ?? false
        }
      )
      if let currentItem {
        handleItemChange(currentItem)
      }
    }
  }

  private func handleObservedItem(_ observed: AVPlayer) {
    stateLock.lock()
    let matches = avPlayer === observed
    stateLock.unlock()
    guard matches else { return }
    handleItemChange(observed.currentItem)
  }

  private func updateActivation(equalizer: Bool? = nil, reverb: Int? = nil) {
    var completionsToFlush: [() -> Void] = []
    stateLock.lock()
    if let equalizer { equalizerActive = equalizer }
    if let reverb { reverbPercent = reverb }
    let currentItem = item ?? avPlayer?.currentItem
    if let currentItem, item !== currentItem {
      item = currentItem
      preparedItem = nil
      installed = nil
    }
    if activeLocked {
      if installed == nil, load == nil, let target = item {
        preparedItem = nil
        startLoadLocked(for: target)
      }
    } else if !pendingCompletions.isEmpty {
      load?.cancel()
      load = nil
      loadTimeout?.cancel()
      loadTimeout = nil
      loadToken = nil
      completionsToFlush = pendingCompletions
      pendingCompletions.removeAll()
    }
    stateLock.unlock()
    completionsToFlush.forEach { $0() }
  }

  private func handleItemChange(_ nextItem: AVPlayerItem?) {
    var cleared: ClearedItem?
    var shouldReportAvailable = false

    stateLock.lock()
    if item !== nextItem {
      cleared = clearItemLocked()
      item = nextItem
      shouldReportAvailable = true
    }
    if activeLocked, installed == nil, load == nil, let target = item, preparedItem !== target {
      startLoadLocked(for: target)
    }
    stateLock.unlock()

    if let detachedItem = cleared?.item, let detachedInstalled = cleared?.installed,
      detachedItem.audioMix === detachedInstalled {
      detachedItem.audioMix = nil
    }
    if shouldReportAvailable {
      reportUnavailable(false)
    }
  }

  private func prepareItemForPlayback(_ targetItem: AVPlayerItem, completion: @escaping () -> Void) -> Bool {
    var cleared: ClearedItem?
    var shouldReportAvailable = false

    stateLock.lock()
    if item !== targetItem {
      cleared = clearItemLocked()
      item = targetItem
      shouldReportAvailable = true
    }

    let shouldWait: Bool
    if !activeLocked || installed != nil || preparedItem === targetItem || targetItem.status == .failed {
      shouldWait = false
    } else {
      pendingCompletions.append(completion)
      if load == nil {
        startLoadLocked(for: targetItem)
      }
      shouldWait = true
    }
    stateLock.unlock()

    if let detachedItem = cleared?.item, let detachedInstalled = cleared?.installed,
      detachedItem.audioMix === detachedInstalled {
      detachedItem.audioMix = nil
    }
    if shouldReportAvailable {
      reportUnavailable(false)
    }
    return shouldWait
  }

  private func startLoadLocked(for targetItem: AVPlayerItem) {
    let token = UUID()
    loadToken = token
    let timeoutDuration = Self.preparationTimeoutNanoseconds
    loadTimeout = Task { [weak self, weak targetItem] in
      try? await Task.sleep(nanoseconds: timeoutDuration)
      guard !Task.isCancelled, let self, let targetItem else { return }
      self.handleLoadTimeout(token: token, targetItem: targetItem)
    }
    load = Task { [weak self, weak targetItem] in
      guard let targetItem else { return }
      let tracks = try? await targetItem.asset.loadTracks(withMediaType: .audio)
      guard !Task.isCancelled else { return }
      self?.finishLoad(token: token, targetItem: targetItem, track: tracks?.first)
    }
  }

  private func handleLoadTimeout(token: UUID, targetItem: AVPlayerItem) {
    let completions: [() -> Void]
    stateLock.lock()
    guard loadToken == token, item === targetItem else {
      stateLock.unlock()
      return
    }
    loadTimeout = nil
    preparedItem = targetItem
    completions = pendingCompletions
    pendingCompletions.removeAll()
    stateLock.unlock()
    completions.forEach { $0() }
  }

  private func finishLoad(token: UUID, targetItem: AVPlayerItem, track: AVAssetTrack?) {
    let shouldInstall: Bool
    let boundPlayer: AudioPlayer?
    let completions: [() -> Void]

    stateLock.lock()
    guard loadToken == token, item === targetItem else {
      stateLock.unlock()
      return
    }
    loadTimeout?.cancel()
    loadTimeout = nil
    load = nil
    loadToken = nil
    if activeLocked && installed == nil {
      preparedItem = targetItem
      shouldInstall = true
    } else {
      shouldInstall = false
    }
    boundPlayer = audioPlayer
    completions = pendingCompletions
    pendingCompletions.removeAll()
    stateLock.unlock()

    if shouldInstall {
      if let track, let audioMix = mix.makeMix(track: track) {
        let applied = boundPlayer?.puukInstallAudioMix(audioMix, on: targetItem)
        var stillCurrent = false
        stateLock.lock()
        if item === targetItem {
          installed = applied
          stillCurrent = true
        }
        stateLock.unlock()
        if stillCurrent {
          reportUnavailable(applied == nil)
        }
      } else {
        stateLock.lock()
        let stillCurrent = item === targetItem
        stateLock.unlock()
        if stillCurrent {
          reportUnavailable(true)
        }
      }
    }

    completions.forEach { $0() }
  }

  private func reportUnavailable(_ value: Bool) {
    stateLock.lock()
    unavailable = value
    stateLock.unlock()
    DispatchQueue.main.async { [weak self] in
      self?.sendEvent("availability", ["unavailable": value])
    }
  }

  private func clearItemLocked() -> ClearedItem {
    load?.cancel()
    load = nil
    loadTimeout?.cancel()
    loadTimeout = nil
    loadToken = nil
    let completions = pendingCompletions
    pendingCompletions.removeAll()
    let oldItem = item
    let oldInstalled = installed
    installed = nil
    preparedItem = nil
    item = nil
    return ClearedItem(completions: completions, item: oldItem, installed: oldInstalled)
  }
}

import AVFoundation
import UIKit
import UIKit.UIGestureRecognizerSubclass
import ExpoAudio
import ExpoModulesCore

private final class LyricsPan: UIPanGestureRecognizer {
  private var origin: CGPoint?

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesBegan(touches, with: event)
    origin = touches.first?.location(in: view)
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    if state == .possible, let origin, let point = touches.first?.location(in: view) {
      if abs(point.x - origin.x) > 35 { state = .failed; return }
      guard abs(point.y - origin.y) > 6 else { return }
      super.touchesMoved(touches, with: event)
      if state == .possible { state = .began }
    } else {
      super.touchesMoved(touches, with: event)
    }
  }

  override func reset() {
    super.reset()
    origin = nil
  }
}

final class PuukLyricsView: ExpoView, UIScrollViewDelegate {
  let onLinePress = EventDispatcher()
  let onDragStart = EventDispatcher()
  let onInteractionEnd = EventDispatcher()

  weak var player: AudioPlayer?
  var attempt = ""
  var fallbackTime = 0.0
  var visible = false
  var smoothScroll = false
  var compact = false
  var topInset: CGFloat = 0
  var bottomInset: CGFloat = 34
  var fontScale: CGFloat = 1
  var emptyText = ""
  var seekHint = ""

  private let scroll = UIScrollView()
  private lazy var lyricsPan = LyricsPan(target: self, action: #selector(dragLyrics(_:)))
  private var manualAnchor: CGFloat = 0
  private var dragOrigin: CGFloat = 0
  private var momentum: LyricScrollMotion?
  private var dragBounds: LyricScrollBounds {
    LyricScrollBounds(anchor: manualAnchor, contentHeight: scroll.contentSize.height, viewport: bounds.height)
  }
  private let spinner = UIActivityIndicatorView(style: .large)
  private let message = UILabel()
  private var document = LyricsDocument.empty
  private var timeline = LyricsTimeline(rows: [])
  private var wordTimeline = LyricWordTimeline(rows: [])
  private var settledLinerStop: Int?
  private var hasWords = false
  private var layouts: [LyricLayout] = []
  private var rows: [Int: LyricRowView] = [:]
  private var voiceOverRowsInstalled = false
  private var displayLink: CADisplayLink?
  private var timeJumpObserver: NSObjectProtocol?
  private var returnTimer: Timer?
  private var active = -1
  private var seconds = 0.0
  private var manual = false
  private var positioning = false
  private var newDocument = true
  private var lastWidth: CGFloat = -1
  private var lastScale: CGFloat = -1
  private var lastTop: CGFloat = -1
  private var lastVisible = false
  private var lastAttempt = ""
  private var snapUntil = 0.0
  private var synced: Bool { document.mode == .synced }
  private var focalY: CGFloat { max(160, bounds.height * 0.4) }
  private var hasFocus: Bool { layouts.indices.contains(active) }
  private var targetOffset: CGFloat { hasFocus ? layouts[active].midY - focalY : 0 }
  private var followsLiner: Bool { smoothScroll && !manual && !UIAccessibility.isReduceMotionEnabled }
  private let idleClockFPS = 10

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    scroll.delegate = self
    scroll.contentInsetAdjustmentBehavior = .never
    scroll.showsVerticalScrollIndicator = false
    scroll.scrollsToTop = false
    lyricsPan.maximumNumberOfTouches = 1
    lyricsPan.isEnabled = false
    addGestureRecognizer(lyricsPan)
    scroll.panGestureRecognizer.addTarget(self, action: #selector(panEnded))
    let tap = UITapGestureRecognizer(target: self, action: #selector(touchedLyrics))
    tap.cancelsTouchesInView = false
    scroll.addGestureRecognizer(tap)
    addSubview(scroll)
    message.textColor = UIColor.white.withAlphaComponent(0.5)
    message.textAlignment = .center
    message.numberOfLines = 0
    addSubview(message)
    spinner.color = .white
    addSubview(spinner)
    let notifications = NotificationCenter.default
    for name in [UIAccessibility.voiceOverStatusDidChangeNotification,
                 UIAccessibility.reduceMotionStatusDidChangeNotification,
                 UIApplication.didBecomeActiveNotification, UIApplication.didEnterBackgroundNotification] {
      notifications.addObserver(self, selector: #selector(environmentChanged), name: name, object: nil)
    }
  }

  func load(_ json: String) {
    document = (try? JSONDecoder().decode(LyricsDocument.self, from: Data(json.utf8))) ?? .empty
    timeline = LyricsTimeline(rows: document.rows)
    wordTimeline = LyricWordTimeline(rows: document.rows)
    hasWords = document.rows.contains(where: { $0.hasWords })
    newDocument = true
  }

  func commitProps() {
    if visible != lastVisible || lastAttempt != attempt || newDocument {
      resetFollowing()
      lastVisible = visible
      lastAttempt = attempt
    }
    message.text = emptyText
    message.font = .systemFont(ofSize: 18 * fontScale)
    accessibilityElementsHidden = !visible
    configureScrolling()
    for row in rows.values where synced { row.accessibilityHint = seekHint }
    setNeedsLayout()
    updateClock()
  }

  private func configureScrolling() {
    let usesLyricsPan = visible && synced && !UIAccessibility.isVoiceOverRunning
    // Keep UIScrollView as the viewport. Only one recognizer owns its offset.
    lyricsPan.isEnabled = usesLyricsPan
    if scroll.isScrollEnabled != visible { scroll.isScrollEnabled = visible }
    scroll.panGestureRecognizer.isEnabled = visible && !usesLyricsPan
  }

  private func resetFollowing() {
    momentum = nil
    returnTimer?.invalidate()
    returnTimer = nil
    manual = false
    snapUntil = CACurrentMediaTime() + 0.25
    scroll.layer.removeAnimation(forKey: "returnFade")
    scroll.setContentOffset(scroll.contentOffset, animated: false)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { resetFollowing() }
    updateClock()
  }

  @objc private func environmentChanged() {
    voiceOverRowsInstalled = false
    if UIApplication.shared.applicationState != .active { resetFollowing() }
    configureScrolling()
    updateClock()
    setNeedsLayout()
  }

  // Core Animation drives the display only while this screen is visible. AVPlayer owns
  // the timebase, so a pause, stall, playback-rate change or seek needs no extrapolation.
  private func updateClock() {
    let running = window != nil && visible && synced && (player != nil || momentum != nil) &&
      UIApplication.shared.applicationState == .active
    if !running {
      displayLink?.invalidate()
      displayLink = nil
    } else if displayLink == nil {
      let link = CADisplayLink(target: self, selector: #selector(tick))
      link.preferredFramesPerSecond = idleClockFPS
      link.add(to: .main, forMode: .common)
      displayLink = link
    }
    if running && smoothScroll && player != nil {
      if timeJumpObserver == nil {
        timeJumpObserver = NotificationCenter.default.addObserver(
          forName: AVPlayerItem.timeJumpedNotification, object: nil, queue: .main
        ) { [weak self] notification in
          guard let item = notification.object as? AVPlayerItem else { return }
          let itemID = ObjectIdentifier(item)
          MainActor.assumeIsolated {
            guard let self, self.displayLink != nil,
                  let current = self.player?.ref.currentItem, ObjectIdentifier(current) == itemID else { return }
            self.tick()
          }
        }
      }
    } else if let observer = timeJumpObserver {
      NotificationCenter.default.removeObserver(observer)
      timeJumpObserver = nil
    }
  }

  private func readTime() -> Double {
    guard let player else { return fallbackTime }
    return player.puukLyricsPosition(for: attempt.isEmpty ? nil : attempt) ?? 0
  }

  @objc private func tick() {
    guard synced, !newDocument else { return }
    if var motion = momentum {
      let running = motion.advance(to: CACurrentMediaTime())
      momentum = running ? motion : nil
      scroll.setContentOffset(CGPoint(x: 0, y: motion.offset), animated: false)
      if !running { updateClock() }
    }
    let time = readTime()
    let playing = player?.ref.timeControlStatus == .playing
    let stopIndex = followsLiner ? document.movingStop(at: time) : -1
    let rate = Double(player?.ref.rate ?? 0)
    // Allow for one idle poll plus 25 ms to switch cadence before the lift.
    let linerMoves = playing && followsLiner && document.needsLinerFrames(
      at: time, stopIndex: stopIndex, rate: rate, leadTime: 1.0 / Double(idleClockFPS) + 0.025
    )
    let wordFrames = hasWords && !UIAccessibility.isReduceMotionEnabled
    let fps = momentum != nil || playing && (wordFrames || linerMoves) ? 0 : idleClockFPS
    if displayLink?.preferredFramesPerSecond != fps { displayLink?.preferredFramesPerSecond = fps }
    guard seconds != time else {
      if followsLiner && settledLinerStop == nil && !playing {
        for row in rows.values where row.layer.shadowOpacity > 0 { row.layer.shadowOpacity = 0 }
      }
      return
    }
    let previousTime = seconds
    seconds = time
    let next = timeline.active(at: seconds)
    let atRest = stopIndex < 0 || time >= (document.stops?[stopIndex].end ?? time)
    let linerChanged = followsLiner && (!atRest || settledLinerStop != stopIndex)
    if next == active && !hasWords && !linerChanged { return }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    if active != next {
      active = next
      focus(animate: true)
    }
    if followsLiner && (linerChanged || settledLinerStop == nil) {
      updateLinerMotion(stopIndex, rate: rate)
    }
    updateChangedWords(from: previousTime)
    CATransaction.commit()
  }

  private func updateChangedWords(from previousTime: Double) {
    guard hasWords else { return }
    let ms = seconds * 1000
    wordTimeline.forEachChanged(from: previousTime * 1000, to: ms) { row, word in
      rows[row]?.updateWord(word, at: ms)
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds.width > 0, bounds.height > 0 else { return }
    positioning = true
    let resized = scroll.frame.size != bounds.size
    scroll.frame = bounds
    let width = max(1, bounds.width - 60)
    let top = synced ? (topInset == 0 ? 47 : topInset) + 115 : topInset + 125
    let rebuild = newDocument || width != lastWidth || fontScale != lastScale || top != lastTop
    let wasNew = newDocument
    if rebuild {
      lastWidth = width
      lastScale = fontScale
      lastTop = top
      newDocument = false
      for row in rows.values { row.removeFromSuperview() }
      rows.removeAll()
      layouts = LyricLayout.measure(document.rows, synced: synced, scale: fontScale, width: width, top: top)
    }
    let end = layouts.last.map { $0.y + $0.height } ?? top
    let bottom = bottomInset + (compact ? 160 : 235)
    let size = CGSize(width: bounds.width, height: end + bottom + (synced ? 0 : 40))
    if scroll.contentSize != size {
      voiceOverRowsInstalled = false
      scroll.contentSize = size
    }
    var inset = UIEdgeInsets.zero
    if synced {
      inset.top = max(60, focalY - (layouts.first?.midY ?? focalY))
      inset.bottom = max(0, bounds.height - focalY + 120)
    }
    if rebuild || resized || scroll.contentInset != inset { voiceOverRowsInstalled = false }
    if scroll.contentInset != inset { scroll.contentInset = inset }
    scroll.isHidden = document.mode != .plain && !synced
    message.isHidden = document.mode != .empty
    let messageSize = message.sizeThatFits(CGSize(width: bounds.width, height: .greatestFiniteMagnitude))
    message.frame = CGRect(x: 0, y: 100, width: bounds.width, height: ceil(messageSize.height))
    spinner.center = CGPoint(x: bounds.midX, y: 200 + spinner.bounds.height / 2)
    if document.mode == .loading && visible { spinner.startAnimating() } else { spinner.stopAnimating() }

    if synced {
      let previousTime = seconds
      seconds = readTime()
      active = timeline.active(at: seconds)
      // New rows initialize all their words in reconcileRows. Existing rows
      // must follow a time change observed by layout between display ticks.
      if !rebuild && hasWords && previousTime != seconds {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        updateChangedWords(from: previousTime)
        CATransaction.commit()
      }
    } else if wasNew {
      scroll.contentOffset = .zero
    }
    positioning = false
    if synced && (rebuild || resized || !manual && abs(scroll.contentOffset.y - targetOffset) > 0.5) {
      focus(animate: false)
    } else {
      reconcileRows()
    }
    if smoothScroll { refreshLinerMotion() }
  }

  // Binary searches over the measured heights keep a manual drag proportional to visible rows.
  private func firstRow(endingAfter y: CGFloat) -> Int {
    var low = 0, high = layouts.count
    while low < high {
      let middle = (low + high) / 2
      let row = layouts[middle]
      if row.y + row.height < y { low = middle + 1 } else { high = middle }
    }
    return low
  }

  @discardableResult
  private func reconcileRows() -> Set<Int> {
    guard !positioning else { return [] }
    // VoiceOver mounts the complete document. Scrolling only moves these same
    // controls, whose accessibility labels, focus and actions stay on the views.
    let voiceOver = UIAccessibility.isVoiceOverRunning
    if voiceOver && voiceOverRowsInstalled && rows.count == layouts.count { return [] }
    let height = bounds.height
    let offset = scroll.contentOffset.y
    var needed = Set<Int>()
    func includeWindow(_ lower: CGFloat, _ upper: CGFloat) {
      var index = firstRow(endingAfter: lower)
      while index < layouts.count && layouts[index].y <= upper {
        needed.insert(index)
        index += 1
      }
    }
    if voiceOver { needed.formUnion(layouts.indices) }
    else {
      includeWindow(offset - height, offset + 2 * height)
      if manual && hasFocus { includeWindow(targetOffset, targetOffset + height) }
      if hasFocus { needed.insert(active) }
    }
    for index in Set(rows.keys).subtracting(needed) {
      rows.removeValue(forKey: index)?.removeFromSuperview()
    }
    let added = needed.subtracting(rows.keys)
    for index in added.sorted() {
      let model = document.rows[index]
      let row = LyricRowView(index: index, row: model, layout: layouts[index],
                             width: lastWidth, synced: synced)
      if synced {
        row.accessibilityHint = seekHint
        row.addTarget(self, action: #selector(linePressed(_:)), for: .touchUpInside)
        row.focus(active: active, manual: manual, positionShift: 0, animate: false)
        row.updateWords(at: seconds * 1000)
      }
      scroll.addSubview(row)
      rows[index] = row
    }
    if voiceOver {
      scroll.accessibilityElements = layouts.indices.compactMap { rows[$0] }.filter(\.isAccessibilityElement)
    } else { scroll.accessibilityElements = nil }
    voiceOverRowsInstalled = voiceOver
    return added
  }

  private func focus(animate: Bool) {
    settledLinerStop = nil
    let previousOffset = scroll.contentOffset.y
    if !manual {
      positioning = true
      scroll.setContentOffset(CGPoint(x: 0, y: targetOffset), animated: false)
      positioning = false
    }
    let shift = scroll.contentOffset.y - previousOffset
    let added = reconcileRows()
    let moves = animate && visible && CACurrentMediaTime() >= snapUntil && !UIAccessibility.isReduceMotionEnabled
    for (index, row) in rows where !added.contains(index) {
      row.focus(active: active, manual: manual,
                positionShift: smoothScroll && !manual ? nil : shift, animate: moves)
    }
  }

  private func refreshLinerMotion() {
    settledLinerStop = nil
    guard !manual else { return }
    let stopIndex = followsLiner ? document.movingStop(at: seconds) : -1
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    updateLinerMotion(stopIndex, rate: Double(player?.ref.rate ?? 0))
    CATransaction.commit()
  }

  private func updateLinerMotion(_ stopIndex: Int, rate: Double) {
    // The model offset follows the selected timestamp for hit testing, manual
    // browsing and virtualization. Each row samples its visual offset from audio.
    guard let stops = document.stops, stops.indices.contains(stopIndex) else {
      guard settledLinerStop != -1 else { return }
      for row in rows.values { row.positionForLiner(0, trail: 0) }
      settledLinerStop = -1
      return
    }
    let to = stops[stopIndex]
    let moving = seconds < to.end
    if !moving && settledLinerStop == stopIndex { return }
    settledLinerStop = moving ? nil : stopIndex

    let from = stopIndex > 0 ? stops[stopIndex - 1] : nil
    let fromOffset = from.map { layouts[$0.row].midY - focalY } ?? 0
    let travel = layouts[to.row].midY - focalY - fromOffset
    let frame = LinerFrame(transition: to, seconds: seconds, rate: rate,
                           scrollOffset: scroll.contentOffset.y, fromOffset: fromOffset, travel: travel)
    let origin = from?.row ?? to.row
    for (index, row) in rows {
      let position = frame[abs(index - origin)]
      row.positionForLiner(position.offset, trail: position.trail)
    }
  }

  @objc private func linePressed(_ row: LyricRowView) {
    guard visible, document.rows.indices.contains(row.index) else { return }
    resetFollowing()
    if let time = document.rows[row.index].time {
      onLinePress(["time": time, "attempt": attempt])
    }
    onInteractionEnd()
    focus(animate: false)
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    if !newDocument { reconcileRows() }
  }

  @objc private func dragLyrics(_ pan: UIPanGestureRecognizer) {
    guard visible, synced else { return }
    switch pan.state {
    case .began:
      momentum = nil
      if !manual { manualAnchor = scroll.contentOffset.y }
      dragOrigin = dragBounds.unresisted(scroll.contentOffset.y)
      beginInteraction()
      fallthrough
    case .changed:
      let y = dragBounds.drag(dragOrigin - pan.translation(in: self).y)
      scroll.setContentOffset(CGPoint(x: 0, y: y), animated: false)
    case .ended, .cancelled, .failed:
      guard manual else { return }
      let limits = dragBounds
      if UIAccessibility.isReduceMotionEnabled {
        scroll.contentOffset.y = limits.limit(scroll.contentOffset.y)
      } else {
        let velocity = pan.state == .ended ? -pan.velocity(in: self).y : 0
        momentum = LyricScrollMotion(offset: scroll.contentOffset.y, velocity: velocity,
                                     bounds: limits, time: CACurrentMediaTime())
        updateClock()
        displayLink?.preferredFramesPerSecond = 0
      }
      interactionEnded()
    default: break
    }
  }

  func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
    beginInteraction()
  }

  private func beginInteraction() {
    returnTimer?.invalidate()
    onDragStart()
    if synced {
      manual = true
      scroll.layer.removeAnimation(forKey: "returnFade")
      focus(animate: true)
    }
  }

  @objc private func touchedLyrics() {
    if synced && visible { interactionEnded() }
  }

  @objc private func panEnded() {
    switch scroll.panGestureRecognizer.state {
    case .cancelled, .failed: interactionEnded()
    default: break
    }
  }

  func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate: Bool) {
    interactionEnded()
  }

  func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
    if !synced { onInteractionEnd() }
  }

  private func interactionEnded() {
    guard visible else { return }
    onInteractionEnd()
    returnTimer?.invalidate()
    guard synced && manual else { return }
    returnTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { [weak self] _ in
      MainActor.assumeIsolated { self?.resumeFollowing() }
    }
  }

  private func resumeFollowing() {
    momentum = nil
    updateClock()
    manual = false
    let far = abs(scroll.contentOffset.y - targetOffset) >= bounds.height
    if far && !UIAccessibility.isReduceMotionEnabled {
      let fade = CABasicAnimation(keyPath: "opacity")
      fade.fromValue = 0
      fade.toValue = 1
      fade.duration = 0.15
      scroll.layer.add(fade, forKey: "returnFade")
    }
    focus(animate: !far)
    if smoothScroll { refreshLinerMotion() }
  }
}

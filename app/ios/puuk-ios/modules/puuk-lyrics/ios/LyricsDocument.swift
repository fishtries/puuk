import Foundation

struct LyricSegment: Decodable {
  let text: String
  let isWord: Bool
  let startMs: Double?
  let endMs: Double?

  func progress(at milliseconds: Double) -> Double {
    guard isWord, let startMs, let endMs, endMs > startMs else { return 0 }
    return min(1, max(0, (milliseconds - startMs) / (endMs - startMs)))
  }
}

struct LyricRow: Decodable {
  let type: String?
  let text: String?
  let time: Double?
  let segments: [LyricSegment]?
  var hasWords: Bool { segments?.contains(where: { $0.isWord }) == true }
}

struct LinerTransition: Decodable {
  let row: Int
  let start: Double
  let end: Double

  // Keep the displacement samples in sync with linerMotion.js.
  private static let curves: [[Double]] = [
    [0, 0.0, 0.005, 0.014, 0.023, 0.039, 0.055, 0.085, 0.133, 0.187, 0.288, 0.48, 0.694, 0.809, 0.877, 0.928, 0.959, 0.975, 0.986, 0.992, 1],
    [0, 0.003, 0.014, 0.014, 0.022, 0.038, 0.053, 0.069, 0.101, 0.151, 0.219, 0.33, 0.536, 0.716, 0.821, 0.874, 0.919, 0.948, 0.963, 0.979, 1],
    [0, 0.014, 0.014, 0.014, 0.022, 0.038, 0.053, 0.069, 0.1, 0.134, 0.186, 0.262, 0.397, 0.609, 0.761, 0.859, 0.906, 0.937, 0.963, 0.979, 1],
  ]
  func progress(at seconds: Double, distance: Int) -> CGFloat {
    let p = (seconds - start) / max(0.001, end - start)
    let positions = Self.curves[min(2, distance)]
    let x = min(1, max(0, p)) * Double(positions.count - 1)
    let i = min(positions.count - 2, Int(x))
    return CGFloat(positions[i] + (positions[i + 1] - positions[i]) * (x - Double(i)))
  }
}

// All rows at distance two or more follow the same curve. Sample each curve
// at the two original audio times once per frame, without retaining past frames.
struct LinerFrame {
  typealias Position = (offset: CGFloat, trail: CGFloat)
  private let center: Position
  private let adjacent: Position
  private let distant: Position

  init(transition: LinerTransition, seconds: Double, rate: Double,
       scrollOffset: CGFloat, fromOffset: CGFloat, travel: CGFloat) {
    let moving = seconds < transition.end
    func sample(_ distance: Int) -> Position {
      let p = moving ? transition.progress(at: seconds, distance: distance) : 1
      let earlier = moving && rate > 0
        ? transition.progress(at: seconds - 0.016 * rate, distance: distance) : p
      return (scrollOffset - (fromOffset + travel * p), min(12, max(-12, travel * (p - earlier))))
    }
    center = sample(0)
    adjacent = sample(1)
    distant = sample(2)
  }

  subscript(distance: Int) -> Position {
    distance == 0 ? center : distance == 1 ? adjacent : distant
  }
}

struct LyricsDocument: Decodable {
  enum Mode: String, Decodable { case loading, empty, synced, plain }
  let mode: Mode
  let rows: [LyricRow]
  var stops: [LinerTransition]?

  func movingStop(at seconds: Double) -> Int {
    guard let stops else { return -1 }
    var low = 0, high = stops.count
    while low < high {
      let mid = (low + high) / 2
      if stops[mid].start <= seconds { low = mid + 1 } else { high = mid }
    }
    return low - 1
  }

  func needsLinerFrames(at seconds: Double, stopIndex: Int, rate: Double, leadTime: Double) -> Bool {
    guard let stops, rate > 0 else { return false }
    if stops.indices.contains(stopIndex), seconds < stops[stopIndex].end { return true }
    let next = stopIndex + 1
    // At playback speeds above 1× the low-rate polls are farther apart in song time.
    return stops.indices.contains(next) && stops[next].start - seconds <= leadTime * rate
  }

  static let empty = LyricsDocument(mode: .empty, rows: [])
}

// Word-lyric display order can differ from time order when two voices overlap.
struct LyricsTimeline {
  private let starts: [(time: Double, row: Int)]

  init(rows: [LyricRow]) {
    starts = rows.enumerated().compactMap { index, row in
      row.time.map { (time: $0, row: index) }
    }.sorted { ($0.time, $0.row) < ($1.time, $1.row) }
  }

  func active(at time: Double) -> Int {
    var low = 0, high = starts.count
    while low < high {
      let mid = low + (high - low) / 2
      if starts[mid].time <= time { low = mid + 1 } else { high = mid }
    }
    return low == 0 ? -1 : starts[low - 1].row
  }
}

// A word changes between two samples exactly when its open timing interval
// intersects the span between them. This also covers backwards and skipped words.
struct LyricWordTimeline {
  private struct Word {
    let row: Int
    let index: Int
    let start: Double
    let end: Double
  }

  private let words: [Word]
  // Each midpoint stores the latest end in its subtree of the start-sorted array.
  private let latestEnd: [Double]

  init(rows: [LyricRow]) {
    var sorted: [Word] = []
    for (rowIndex, row) in rows.enumerated() where row.type != "stanza" {
      // LyricRowView stores only words, including words without valid timing.
      var wordIndex = 0
      for segment in row.segments ?? [] where segment.isWord {
        if let start = segment.startMs, let end = segment.endMs, start < end {
          sorted.append(Word(row: rowIndex, index: wordIndex, start: start, end: end))
        }
        wordIndex += 1
      }
    }
    sorted.sort { $0.start < $1.start }
    var ends = Array(repeating: -Double.infinity, count: sorted.count)
    func indexEnds(_ range: Range<Int>) -> Double {
      guard !range.isEmpty else { return -.infinity }
      let mid = range.lowerBound + range.count / 2
      let left = indexEnds(range.lowerBound..<mid)
      let right = indexEnds((mid + 1)..<range.upperBound)
      ends[mid] = max(sorted[mid].end, max(left, right))
      return ends[mid]
    }
    _ = indexEnds(sorted.indices)
    words = sorted
    latestEnd = ends
  }

  func forEachChanged(from previousMs: Double, to currentMs: Double, _ update: (Int, Int) -> Void) {
    guard previousMs != currentMs else { return }
    let lower = min(previousMs, currentMs)
    let upper = max(previousMs, currentMs)
    func visit(_ range: Range<Int>) {
      guard !range.isEmpty else { return }
      let mid = range.lowerBound + range.count / 2
      guard latestEnd[mid] > lower else { return }
      visit(range.lowerBound..<mid)
      let word = words[mid]
      guard word.start < upper else { return }
      if word.end > lower { update(word.row, word.index) }
      visit((mid + 1)..<range.upperBound)
    }
    visit(words.indices)
  }
}

// Values mirror the animation used by the React Native renderer (lyricDepth.js).
struct LyricAppearance {
  let scale: CGFloat
  let opacity: Float
  let brightness: CGFloat

  init(row: Int, active: Int, manual: Bool) {
    let distance = abs(row - active)
    brightness = row == active ? 1 : manual ? 0.85 : distance <= 1 ? 0.6 : 0.25
    if manual { (scale, opacity) = (row == active ? 1.03 : 1, 1) }
    else if active < 0 { (scale, opacity) = (0.97, max(0.12, 0.75 - Float(row) * 0.14)) }
    else {
      switch distance {
      case 0: (scale, opacity) = (1.03, 1)
      case 1: (scale, opacity) = (0.985, 0.65)
      case 2: (scale, opacity) = (0.97, 0.42)
      case 3: (scale, opacity) = (0.955, 0.25)
      default: (scale, opacity) = (0.94, max(0.08, 0.25 - Float(distance - 3) * 0.04))
      }
    }
  }
}

struct LyricSpring {
  let delay: Double
  let stiffness: CGFloat
  let damping: CGFloat
  let mass: CGFloat

  init(row: Int, active: Int, manual: Bool) {
    let delta = row - active
    if manual { (delay, stiffness, damping, mass) = (0, 260, 28, 0.55) }
    else if active < 0 { (delay, stiffness, damping, mass) = (0, 175, 21, 0.85) }
    else if delta == 0 { (delay, stiffness, damping, mass) = (0, 185, 20, 0.8) }
    else if delta < 0 {
      let d = -delta
      delay = d <= 3 ? [0.045, 0.10, 0.16][d - 1] : min(0.38, 0.16 + Double(d - 3) * 0.04)
      (stiffness, damping, mass) = (170, 21, 0.85)
    } else {
      delay = delta <= 4 ? [0.13, 0.23, 0.31, 0.38][delta - 1] : min(0.5, 0.38 + Double(delta - 4) * 0.04)
      let d = CGFloat(delta)
      (stiffness, damping, mass) = (max(120, 180 - d * 9), min(26, 20 + d * 0.9), min(1.4, 0.8 + d * 0.1))
    }
  }
}

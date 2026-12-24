// swiftc modules/puuk-lyrics/ios/LyricsDocument.swift modules/puuk-lyrics/ios/LyricScrollMotion.swift tests/lyrics/main.swift -o /tmp/test-lyrics
import Foundation

let json = """
{"mode":"synced","rows":[
  {"time":2,"text":"First voice"},
  {"time":1,"text":"Earlier entry"},
  {"time":2,"text":"Другой 🎶","segments":[
    {"isWord":true,"text":"Другой","startMs":2000,"endMs":3000},
    {"isWord":false,"text":" "},
    {"isWord":true,"text":"🎶","startMs":2500,"endMs":3500}]},
  {"time":null,"text":"Untimed tail"}]}
"""
let doc = try JSONDecoder().decode(LyricsDocument.self, from: Data(json.utf8))
let timeline = LyricsTimeline(rows: doc.rows)
for (time, row) in [(0.0, -1), (1, 1), (2, 2), (60, 2), (1.5, 1), (0, -1)] {
  precondition(timeline.active(at: time) == row)
}
let segments = doc.rows[2].segments!
precondition(doc.rows[2].hasWords && !doc.rows[0].hasWords)
precondition(segments.map(\.text).joined() == doc.rows[2].text)
precondition(segments.map { $0.progress(at: 2750) } == [0.75, 0, 0.25])
precondition(segments.map { $0.progress(at: 3500) } == [1, 0, 1])
precondition(segments.map { $0.progress(at: 2050) } == [0.05, 0, 0])
precondition(LyricsTimeline(rows: []).active(at: 20) == -1)
let plain = try JSONDecoder().decode(LyricsDocument.self, from: Data(
  #"{"mode":"plain","rows":[{"type":"header","text":"Verse"},{"type":"stanza"},{"type":"lyric","text":"Текст"}]}"#.utf8))
precondition(plain.rows.map(\.type) == ["header", "stanza", "lyric"])
precondition(LyricAppearance(row: 0, active: -1, manual: false).opacity == 0.75)
precondition(LyricAppearance(row: 10, active: 0, manual: true).opacity == 1)
precondition(LyricAppearance(row: 1, active: 1, manual: false).scale == 1.03)
precondition(LyricSpring(row: 4, active: 2, manual: false).delay == 0.23)
precondition(LyricSpring(row: 0, active: 2, manual: false).delay == 0.10)
precondition(LyricSpring(row: 5, active: 2, manual: true).delay == 0)
print("Passed lyrics timing, overlap, seek and motion checks.")

// Compare the indexed callbacks with repainting every word (including VoiceOver's
// fully mounted document). Word indices exclude punctuation but retain untimed words.
func word(_ start: Double?, _ end: Double?) -> LyricSegment {
  LyricSegment(text: "word", isWord: true, startMs: start, endMs: end)
}
let wordRows = [
  LyricRow(type: nil, text: nil, time: 2, segments: [
    word(2000, 3100), LyricSegment(text: ", ", isWord: false, startMs: nil, endMs: nil),
    word(nil, nil), word(0, 9000), word(2600, 2600), word(3100, 3200)
  ]),
  LyricRow(type: nil, text: nil, time: 1, segments: [word(1800, 2300), word(2000, 3100)]),
]
let wordTimeline = LyricWordTimeline(rows: wordRows)
let wordsByRow = wordRows.map { $0.segments!.filter(\.isWord) }
let times: [Double] = [-1, 0, 50, 1800, 2000, 2000.1, 2300, 2600, 3100, 3200, 4100, 9000, 9500]
for from in times {
  for to in times {
    var observed = wordsByRow.map { $0.map { _ in 0 } }
    wordTimeline.forEachChanged(from: from, to: to) { observed[$0][$1] += 1 }
    for (row, words) in wordsByRow.enumerated() {
      for (i, segment) in words.enumerated() {
        let changed = segment.progress(at: from) != segment.progress(at: to)
        precondition(observed[row][i] == (changed ? 1 : 0))
      }
    }
  }
}
let longSong: [LyricRow] = (0..<1000).map { i in
  let start = Double(i) * 1000
  return LyricRow(type: nil, text: nil, time: Double(i), segments: [word(start, start + 750)])
}
let longTimeline = LyricWordTimeline(rows: longSong)
var changedWords = 0
longTimeline.forEachChanged(from: 500100, to: 500116) { row, index in
  precondition(row == 500 && index == 0)
  changedWords += 1
}
precondition(changedWords == 1)
print("Passed indexed word updates for overlaps, boundaries, gaps, seeks and 1000 mounted rows.")

let bounds = LyricScrollBounds(anchor: 100, contentHeight: 1800, viewport: 800)
precondition(bounds.top == -60 && bounds.bottom == 1600)
precondition(bounds.drag(450) == 450)
precondition(bounds.drag(-160) == -95 && bounds.drag(1700) == 1635)
precondition(bounds.drag(bounds.unresisted(-95)) == -95)
let intro = LyricScrollBounds(anchor: -123, contentHeight: 0, viewport: 800)
precondition(intro.top == -123 && intro.bottom == 600)
for hz in [60, 120] {
  for (start, velocity, edge) in [(-95.0, 0.0, -60.0), (1635.0, 0.0, 1600.0),
                                  (-50.0, -900.0, -60.0), (1590.0, 900.0, 1600.0)] {
    var motion = LyricScrollMotion(offset: start, velocity: velocity, bounds: bounds, time: 0)
    var finished = false
    for frame in 1...(3 * hz) {
      if !motion.advance(to: Double(frame) / Double(hz)) { finished = true; break }
    }
    precondition(finished && abs(motion.offset - edge) < 0.001)
  }
}
print("Passed lyric edge resistance and momentum checks at 60 and 120 Hz.")

let cue = 73.0 / 30
let lift = LinerTransition(row: 1, start: cue - 0.53, end: cue + 0.22)
for (frame, measured) in [(68, [17, 14, 12]), (70, [42, 29, 22]), (73, [62, 60, 56])] {
  for (distance, y) in measured.enumerated() {
    let fraction = lift.progress(at: Double(frame) / 30, distance: distance)
    let travel: CGFloat = distance == 0 ? 70 : 72
    precondition(abs(fraction * travel - CGFloat(y)) < 3)
  }
}
print("Passed reference-frame lyric displacement checks.")

// Compare all three distance groups with the original per-row calculation,
// including reverse travel, a jump into the transition, pause and completion.
for hz in [60, 120] {
  for rate in [-1.0, 0, 0.5, 1, 1.75, 2] {
    for travel: CGFloat in [-137.5, 0, 72.25, 700] {
      for i in (-1...hz).reversed() {
        let seconds = lift.start + Double(i) / Double(hz)
        let frame = LinerFrame(transition: lift, seconds: seconds, rate: rate,
                               scrollOffset: 273.25, fromOffset: -31.125, travel: travel)
        for distance in [0, 1, 2, 3, 10, 999] {
          let moving = seconds < lift.end
          let p = moving ? lift.progress(at: seconds, distance: distance) : 1
          let earlier = moving && rate > 0
            ? lift.progress(at: seconds - 0.016 * rate, distance: distance) : p
          let expected = 273.25 - (-31.125 + travel * p)
          let trail = min(12, max(-12, travel * (p - earlier)))
          precondition(frame[distance].offset == expected && frame[distance].trail == trail)
        }
      }
    }
  }
}
print("Passed exact grouped lyric position and trail comparisons at 60 and 120 Hz.")

let scheduled = LyricsDocument(mode: .synced, rows: [], stops: [
  LinerTransition(row: 0, start: 1.5, end: 2.25),
  LinerTransition(row: 1, start: 5.5, end: 6.25)
])
func needsFrames(at time: Double, rate: Double = 1) -> Bool {
  scheduled.needsLinerFrames(at: time, stopIndex: scheduled.movingStop(at: time),
                             rate: rate, leadTime: 0.125)
}
precondition(!needsFrames(at: 1.3))
precondition(needsFrames(at: 1.4))
precondition(needsFrames(at: 1.3, rate: 2))
precondition(needsFrames(at: 2.0))
precondition(!needsFrames(at: 2.0, rate: 0))
precondition(!needsFrames(at: 2.25))
precondition(!needsFrames(at: 4.9))
precondition(needsFrames(at: 5.45))
precondition(needsFrames(at: 5.5))
precondition(!needsFrames(at: 6.25))
precondition(needsFrames(at: 1.9)) // backward seek into an already visited transition
print("Passed lyric frame scheduling checks.")

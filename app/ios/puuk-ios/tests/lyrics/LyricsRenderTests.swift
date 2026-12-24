import UIKit
import XCTest

final class LyricsRenderTests: XCTestCase {
  @MainActor
  private func render(_ text: String, width: CGFloat, scale: CGFloat) -> UIImage {
    let model = LyricRow(type: nil, text: text, time: 9.29, segments: nil)
    let layout = LyricLayout.measure([model], synced: true, scale: scale, width: width, top: 0)[0]
    let row = LyricRowView(index: 0, row: model, layout: layout, width: width, synced: true)
    row.focus(active: 0, manual: false, positionShift: 0, animate: false)
    return render(row)
  }

  @MainActor
  private func render(_ row: LyricRowView) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: row.bounds.size, format: format).image {
      row.layer.render(in: $0.cgContext)
    }
  }

  @MainActor
  func testRepeatedLinesKeepTheirMasksPositionsAndIndependentActivation() throws {
    let text = "🎶 Длинный повтор строки\nCafe\u{301} and a final line"
    let timedWord = LyricSegment(text: text, isWord: true, startMs: 2000, endMs: 3000)
    let rows = [
      LyricRow(type: nil, text: text, time: 1, segments: nil),
      LyricRow(type: nil, text: text, time: 2, segments: [timedWord]),
      LyricRow(type: "stanza", text: nil, time: nil, segments: nil),
      LyricRow(type: nil, text: text, time: 4, segments: nil),
    ]
    for (width, scale) in [(315.0, 1.0), (260.0, 1.35), (590.0, 1.35), (315.0, 2.0)] {
      let layouts = LyricLayout.measure(rows, synced: true, scale: scale, width: width, top: 47)
      XCTAssertNil(layouts[1].wrappedText)
      XCTAssertEqual(layouts[1].pieces.first?.segment?.startMs, 2000)
      XCTAssertEqual(layouts[2].height, 18)
      XCTAssertEqual(layouts[3].height, layouts[0].height)
      XCTAssertEqual(layouts[3].y, layouts[2].y + 18)
      XCTAssertFalse(layouts[0].wrappedText === layouts[3].wrappedText)
      let reference = try XCTUnwrap(render(text, width: width, scale: scale).pngData())
      var selected: [Double] = []
      var controls: [LyricRowView] = []
      // Enter at the second chorus first, then remount it after a seek.
      for i in [3, 0, 3] {
        let view = LyricRowView(index: i, row: rows[i], layout: layouts[i], width: width, synced: true)
        view.focus(active: i, manual: false, positionShift: 0, animate: false)
        XCTAssertEqual(view.layer.position.y, layouts[i].midY)
        XCTAssertEqual(try XCTUnwrap(render(view).pngData()), reference)
        XCTAssertEqual(view.accessibilityLabel, text)
        XCTAssertTrue(view.accessibilityTraits.contains(.button))
        let time = try XCTUnwrap(rows[view.index].time)
        view.addAction(UIAction { _ in selected.append(time) }, for: .touchUpInside)
        XCTAssertTrue(view.accessibilityActivate())
        controls.append(view)
      }
      XCTAssertEqual(selected, [4, 1, 4])
      let firstMask = try XCTUnwrap(controls[0].subviews.first?.layer.mask)
      let secondMask = try XCTUnwrap(controls[1].subviews.first?.layer.mask)
      XCTAssertFalse(firstMask === secondMask)
      controls[0].isHighlighted = true
      XCTAssertEqual(controls[1].subviews.first?.alpha, 1)
    }
  }

  @MainActor
  func testWrappedLRCActuallyPaintsTheLastWord() throws {
    // Change only the final glyphs. The first visual line must match, and visible
    // pixels on the last line must differ even with a large accessibility font.
    for (width, scale) in [(315.0, 1.0), (260.0, 1.35)] {
      for separator in [" ", "\n"] {
        let prefix = "You're now listening to" + separator + "Camp Vamps Radio, "
        let image = render(prefix + "bitch", width: width, scale: scale)
        let changed = render(prefix + "batch", width: width, scale: scale)
        let first = try XCTUnwrap(image.cgImage)
        let second = try XCTUnwrap(changed.cgImage)
        XCTAssertEqual(first.height, second.height)
        let line = CGFloat(ceil(33 * scale))
        XCTAssertGreaterThanOrEqual(CGFloat(first.height), 48 + 2 * line - 2)
        func crop(_ source: CGImage, y: CGFloat) throws -> Data {
          let rect = CGRect(x: 0, y: y, width: width, height: line)
          let cropped = try XCTUnwrap(source.cropping(to: rect))
          return try XCTUnwrap(UIImage(cgImage: cropped).pngData())
        }
        XCTAssertEqual(try crop(first, y: 24), try crop(second, y: 24))
        XCTAssertNotEqual(try crop(first, y: CGFloat(first.height) - 24 - line),
                          try crop(second, y: CGFloat(second.height) - 24 - line))
      }
    }
  }
}

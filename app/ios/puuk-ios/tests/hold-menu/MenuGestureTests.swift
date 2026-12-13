import XCTest
import Vision

final class MenuGestureTests: XCTestCase {
    let app = XCUIApplication()

    private var track: XCUIElement {
        app.descendants(matching: .any)["track-row"]
    }

    private func action(_ title: String) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == %@", title)).firstMatch
    }

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    func testOpenMenuShowsTrackPreview() throws {
        app.launch()
        track.press(forDuration: 0.9)
        XCTAssertTrue(action("Share").waitForExistence(timeout: 4))

        // These strings appear only inside the presented preview. Check pixels so
        // an empty card with populated accessibility labels cannot pass.
        let screenshot = try XCTUnwrap(app.screenshot().image.cgImage)
        let request = VNRecognizeTextRequest()
        request.recognitionLanguages = ["en-US"]
        try VNImageRequestHandler(cgImage: screenshot, options: [:]).perform([request])
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        XCTAssertTrue(text.contains("Singer"), text)
        XCTAssertTrue(text.contains("Album name"), text)

        let measuredWidth = try XCTUnwrap(Double(app.staticTexts["preview-width"].label))
        let expectedMaxWidth = min(360.0, Double(app.frame.width) - 32.0)
        XCTAssertGreaterThan(measuredWidth, 200)
        XCTAssertLessThanOrEqual(measuredWidth, expectedMaxWidth + 0.5)

        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.09)).tap()
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: action("Share"))
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 3), .completed)
        XCTAssertEqual(app.staticTexts["closed"].label, "1")
    }

    // Measure the command in a separate presentation, then replay from the row
    // with one uninterrupted contact at the exact same x coordinate.
    private func selectVertically(_ title: String, from fraction: CGFloat) {
        app.launch()
        let offset = CGVector(dx: fraction, dy: 0.5)
        let source = track.coordinate(withNormalizedOffset: offset)
        let x = source.screenPoint.x
        source.press(forDuration: 0.9)
        let command = action(title)
        XCTAssertTrue(command.waitForExistence(timeout: 4))
        XCTAssertTrue(command.frame.minX <= x && x <= command.frame.maxX)
        let target = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: x, dy: command.frame.midY))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.09)).tap()
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: command)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 3), .completed)
        source.press(forDuration: 0.9, thenDragTo: target, withVelocity: .slow, thenHoldForDuration: 0.2)
        let result = app.staticTexts["result"]
        XCTAssertEqual(result.label, title)
        XCTAssertEqual(result.value as? String, "1")
        XCTAssertEqual(app.staticTexts["opened"].label, "2")
    }

    func testHoldAndSlideDownFromRightOfRow() {
        selectVertically("Artist", from: 0.88)
    }

    func testHoldAndSlideUpFromBottomRow() {
        app.launchArguments = ["-bottomRow"]
        selectVertically("Share", from: 0.2)
    }

    func testUnshareableTrackUsesSameSelectionGesture() {
        app.launchArguments = ["-noLink"]
        selectVertically("Artist", from: 0.5)
    }

    func testDragSidewaysToInsertLinkWithOpeningTouch() {
        app.launch()
        let source = track.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5))
        let field = app.textFields["target"]
        let target = field.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5))
        source.press(forDuration: 0.9, thenDragTo: target, withVelocity: .slow, thenHoldForDuration: 1)
        let expected = "https://web.puuk.fun/track/12345678-1234-4234-8234-123456789abc"
        let inserted = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", expected), object: field)
        XCTAssertEqual(XCTWaiter.wait(for: [inserted], timeout: 4), .completed)
        XCTAssertEqual(app.staticTexts["result"].label, "Ready")
        XCTAssertEqual(app.staticTexts["opened"].label, "1")
    }
}

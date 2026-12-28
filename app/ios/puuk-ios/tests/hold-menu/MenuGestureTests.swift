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

    private func visibleText() throws -> String {
        let screenshot = try XCTUnwrap(app.screenshot().image.cgImage)
        let request = VNRecognizeTextRequest()
        request.recognitionLanguages = ["en-US"]
        try VNImageRequestHandler(cgImage: screenshot, options: [:]).perform([request])
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
    }

    private func checkPreview() throws {
        app.launch()
        track.press(forDuration: 0.9)
        XCTAssertTrue(action("Share").waitForExistence(timeout: 4))

        // Check the settled menu pixels, not the lift or the source's AX labels.
        let text = try visibleText()
        XCTAssertTrue(text.contains("Singer"), text)
        XCTAssertTrue(text.contains("Album name"), text)

        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.09)).tap()
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: action("Share"))
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 3), .completed)
        XCTAssertEqual(app.staticTexts["closed"].label, "1")
        XCTAssertFalse(try visibleText().contains("Singer"))

        // The modal menu can hide the fixture's counters from accessibility.
        let measuredWidth = try XCTUnwrap(Double(app.staticTexts["preview-width"].label))
        let expectedWidth = min(360.0, Double(app.frame.width) - 32.0)
        XCTAssertEqual(measuredWidth, expectedWidth, accuracy: 0.5)
    }

    func testOpenMenuShowsTrackPreview() throws {
        try checkPreview()
    }

    func testPreviewDoesNotDependOnDragInteraction() throws {
        app.launchArguments = ["-noLink"]
        try checkPreview()
    }

    func testHoldAndSlideFromCollectionCards() throws {
        app.launchArguments = ["-collections"]
        app.launch()
        let cases = [
            ("Album", "Studio recording", "Open"),
            ("Artist", "12 tracks", "Open"),
            ("Playlist", "7 tracks", "Edit"),
        ]
        for (name, subtitle, command) in cases {
            let card = app.descendants(matching: .any)[name.lowercased()]
            let source = card.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            try slide(to: command, from: source) {
                let text = try visibleText()
                XCTAssertTrue(text.contains(subtitle), text)
                XCTAssertEqual(action("Share").exists, name != "Playlist")
            }
            XCTAssertEqual(app.staticTexts["result"].label, "\(command) \(name)")
        }
    }

    // Measure the command in a separate presentation, then replay from the source
    // with one uninterrupted contact at the exact same x coordinate.
    private func slide(to title: String, from source: XCUICoordinate, checkMenu: () throws -> Void) rethrows {
        let x = source.screenPoint.x
        source.press(forDuration: 0.9)
        let command = action(title)
        XCTAssertTrue(command.waitForExistence(timeout: 4))
        try checkMenu()
        XCTAssertTrue(command.frame.minX <= x && x <= command.frame.maxX)
        let target = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: x, dy: command.frame.midY))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.09)).tap()
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: command)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 3), .completed)
        source.press(forDuration: 0.9, thenDragTo: target, withVelocity: .slow, thenHoldForDuration: 0.2)
    }

    private func selectVertically(_ title: String, from fraction: CGFloat) {
        app.launch()
        let offset = CGVector(dx: fraction, dy: 0.5)
        slide(to: title, from: track.coordinate(withNormalizedOffset: offset)) {}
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
        // On a 430 pt iPhone the centered menu starts at x=90, while
        // the fixture row ends before the drop field on the right.
        selectVertically("Share", from: 0.3)
    }

    func testUnshareableTrackUsesSameSelectionGesture() {
        app.launchArguments = ["-noLink"]
        selectVertically("Artist", from: 0.5)
    }

    func testCancelledDragClosesOnceAndAllowsAnotherHold() throws {
        app.launch()
        let source = track.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        // Leave the row sideways, below the text field and outside the menu.
        let emptySpace = app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.44))
        source.press(forDuration: 0.9, thenDragTo: emptySpace, withVelocity: .slow, thenHoldForDuration: 0.4)
        let closed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == '1'"),
                                              object: app.staticTexts["closed"])
        XCTAssertEqual(XCTWaiter.wait(for: [closed], timeout: 4), .completed)
        XCTAssertEqual(app.staticTexts["opened"].label, "1")
        XCTAssertEqual(app.staticTexts["result"].label, "Ready")
        source.press(forDuration: 0.9)
        XCTAssertTrue(action("Share").waitForExistence(timeout: 4))
        XCTAssertTrue(try visibleText().contains("Singer"))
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

    func testLocalPlaylistDragAfterMenuHold() {
        app.launchArguments = ["-library"]
        app.launch()
        let source = app.descendants(matching: .any)["playlist"]
            .coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.5))
        let target = source.withOffset(CGVector(dx: app.frame.width * 0.55, dy: 0))
        source.press(forDuration: 0.9, thenDragTo: target, withVelocity: .slow, thenHoldForDuration: 0.4)
        XCTAssertTrue(action("Dropped playlist-test").waitForExistence(timeout: 4))
    }

    func testDragOnlyPinBelowThePinnedRows() {
        app.launchArguments = ["-library"]
        app.launch()
        let source = app.descendants(matching: .any)["playlist"]
            .coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5))
        let target = source.withOffset(CGVector(dx: app.frame.width * 0.7, dy: 160))
        source.press(forDuration: 1, thenDragTo: target, withVelocity: .slow, thenHoldForDuration: 0.4)
        XCTAssertTrue(action("Unpinned playlist-test").waitForExistence(timeout: 4))
    }
}

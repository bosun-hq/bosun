import XCTest

final class FixtureTests: XCTestCase {
    @MainActor
    func testLiveActivityLifecycle() {
        let app = XCUIApplication()
        app.launch()
        for (action, result) in [("Clear", "Cleared"), ("Start", "Started"), ("Update", "Updated"), ("End", "Ended")] {
            app.buttons[action].tap()
            XCTAssertTrue(app.staticTexts[result].waitForExistence(timeout: 8))
        }
    }

    @MainActor
    func testWidgetTimelineAndPrivacy() {
        let app = XCUIApplication()
        app.launch()
        app.buttons["Verify widget timeline"].tap()
        XCTAssertTrue(app.staticTexts["Timeline verified"].waitForExistence(timeout: 8))
    }
    @MainActor
    func testVerifiedRemoteState() {
        let app = XCUIApplication()
        app.launch()
        app.buttons["Verify sealed status"].tap()
        XCTAssertTrue(app.staticTexts["Verified"].waitForExistence(timeout: 8))
        captureIsland("Verified remote state")
    }

    @MainActor
    private func captureIsland(_ label: String) {
        XCUIDevice.shared.press(.home)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        XCTAssertTrue(springboard.wait(for: .runningForeground, timeout: 5))
        _ = springboard.staticTexts["Bosun"].waitForExistence(timeout: 3)
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = "Dynamic Island – \(label)"
        attachment.lifetime = .keepAlways
        add(attachment)
        let top = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.005))
        top.press(forDuration: 0.01, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.70)))
        _ = springboard.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "running")).firstMatch
            .waitForExistence(timeout: 3)
        let lockScreen = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        lockScreen.name = "Notification Center – \(label)"
        lockScreen.lifetime = .keepAlways
        add(lockScreen)
    }
}

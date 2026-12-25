import XCTest

/// What a person sees. The screenshots are kept with the test results.
@MainActor
final class ScreenTests: XCTestCase {
    private func keep(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testTheKeyboardLeavesTheSignInFieldVisible() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["BOSUN_TEST_SERVER"] = ProcessInfo.processInfo.environment["BOSUN_TEST_SERVER"]
        app.launch()
        let field = app.webViews.textFields.firstMatch
        let google = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS 'Google'")).firstMatch
        // The form moves when the ways to sign in arrive.
        XCTAssertTrue(google.waitForExistence(timeout: 60))
        XCTAssertTrue(field.isHittable)
        keep("sign-in")

        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 20))
        field.typeText("person@example.test")
        XCTAssertEqual(field.value as? String, "person@example.test")
        XCTAssertTrue(field.isHittable)
        XCTAssertLessThan(field.frame.maxY, app.keyboards.firstMatch.frame.minY)
        keep("keyboard")
    }
}

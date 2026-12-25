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

    func testSignInWithTheKeyboardAndInTheSystemBrowser() {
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

        app.terminate()
        app.launch()
        XCTAssertTrue(google.waitForExistence(timeout: 60))
        google.tap()
        // The provider's page is Safari's view on top, never the app's own web view.
        let close = app.buttons.matching(NSPredicate(format: "identifier == 'Close' OR label == 'Close' OR label == '关闭'")).firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 30))
        XCTAssertTrue(app.staticTexts["Test provider"].waitForExistence(timeout: 30))
        keep("system-browser")

        // The page kept its attempt, and still waits for the answer.
        close.tap()
        let waiting = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS '取消，换一种方式'")).firstMatch
            .waitForExistence(timeout: 20)
        keep("waiting")
        XCTAssertTrue(waiting, app.debugDescription)
    }
}

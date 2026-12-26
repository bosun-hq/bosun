//! Closing the window only hides it, so opening Bosun again shows the same page with its drafts.

use gpui::{AnyWindowHandle, App, AsyncApp, Window};
use std::time::Duration;

/// A full screen window that is hidden leaves an empty screen behind, so it leaves full screen first.
const LEAVES_FULL_SCREEN: Duration = Duration::from_millis(100);
const LEAVES_FULL_SCREEN_CHECKS: usize = 30;

/// Without a Dock icon there is no way back to a hidden window, so elsewhere it closes.
pub fn keep_when_closed(window: &Window, cx: &App) {
    if !cfg!(target_os = "macos") {
        return;
    }
    window.on_window_should_close(cx, |window, cx| {
        let handle = window.window_handle();
        cx.spawn(async move |cx| hide(handle, cx).await).detach();
        false
    });
}

async fn hide(handle: AnyWindowHandle, cx: &mut AsyncApp) {
    let is_fullscreen = |cx: &mut AsyncApp| handle.update(cx, |_, window, _| window.is_fullscreen()).unwrap_or(false);
    if is_fullscreen(cx) {
        let _ = handle.update(cx, |_, window, _| window.toggle_fullscreen());
        for _ in 0..LEAVES_FULL_SCREEN_CHECKS {
            cx.background_executor().timer(LEAVES_FULL_SCREEN).await;
            if !is_fullscreen(cx) {
                break;
            }
        }
    }
    native::hide(handle, cx);
}

/// Brings Bosun to the front, also when its window is hidden or minimised.
pub async fn show(cx: &mut AsyncApp) {
    let _ = cx.update(|cx| cx.activate(true));
    let handles = cx.update(|cx| cx.windows());
    for handle in handles {
        native::unhide(handle, cx);
        let _ = handle.update(cx, |_, window, _| window.activate_window());
    }
}

/// AppKit reports back while it changes a window, so these run outside of an update.
#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use objc2::msg_send;
    use objc2::runtime::{AnyObject, Bool};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};

    const NONE: *mut AnyObject = std::ptr::null_mut();

    fn window_of(handle: AnyWindowHandle, cx: &mut AsyncApp) -> Option<*mut AnyObject> {
        let view = handle
            .update(cx, |_, window, _| match HasWindowHandle::window_handle(window).ok()?.as_raw() {
                RawWindowHandle::AppKit(appkit) => Some(appkit.ns_view.as_ptr().cast::<AnyObject>()),
                _ => None,
            })
            .ok()??;
        let window: *mut AnyObject = unsafe { msg_send![view, window] };
        (!window.is_null()).then_some(window)
    }

    pub(super) fn hide(handle: AnyWindowHandle, cx: &mut AsyncApp) {
        if let Some(window) = window_of(handle, cx) {
            let _: () = unsafe { msg_send![window, orderOut: NONE] };
        }
    }

    pub(super) fn unhide(handle: AnyWindowHandle, cx: &mut AsyncApp) {
        let Some(window) = window_of(handle, cx) else { return };
        unsafe {
            let minimised: Bool = msg_send![window, isMiniaturized];
            if minimised.as_bool() {
                let _: () = msg_send![window, deminiaturize: NONE];
            }
            // Another copy may have asked while a different app is in front.
            let _: () = msg_send![window, orderFrontRegardless];
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    use super::*;

    pub(super) fn hide(_: AnyWindowHandle, _: &mut AsyncApp) {}
    pub(super) fn unhide(_: AnyWindowHandle, _: &mut AsyncApp) {}
}

//! Native macOS `WKWebView` host attached full-bleed inside the GPUI `NSWindow`'s `contentView`.
//!
//! Bosun runs ONE shared Web UI (`apps/web`) inside the native macOS window without a secondary
//! GPUI shell fallback or wrapper titlebar. This module explicitly references WebKit Objective-C
//! class symbols (and ensures `WebKit.framework` is loaded via `dlopen`) so release linkers
//! (`ld64`/`ld_prime` with `-dead_strip` / `-dead_strip_dylibs`) can never strip WebKit.

use gpui::Window;

/// Standard native Edit menu actions forwarded through AppKit's responder chain to `WKWebView`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditAction {
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
}

/// Whether a link of the page goes to the browser or the mail app. The page checks its links itself (`web-url.ts`); this
/// lets nothing else through, such as a file or the address of another app.
#[cfg(any(target_os = "macos", test))]
fn opens_outside(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once(':') else { return false };
    match scheme.to_ascii_lowercase().as_str() {
        "http" | "https" => rest.strip_prefix("//").is_some_and(|rest| !rest.is_empty() && !rest.starts_with(['/', '?', '#'])),
        "mailto" => !rest.is_empty(),
        _ => false,
    }
}

/// Whether going to `to` would put another site in the place of the app, which the page `from` is.
#[cfg(any(target_os = "macos", test))]
fn leaves_app(from: &str, to: &str) -> bool {
    fn origin(url: &str) -> Option<String> {
        let (scheme, rest) = url.split_once("://")?;
        let host = rest.split(['/', '?', '#']).next()?;
        Some(format!("{scheme}://{host}").to_ascii_lowercase())
    }
    opens_outside(to) && origin(from).is_some() && origin(from) != origin(to)
}

/// Whether the app's own page asks for the microphone, and for nothing else. Neither a preview nor another site gets it.
/// macOS asks the person as well, the first time.
#[cfg(any(target_os = "macos", test))]
fn may_record(page: &str, origin: &str, main_frame: bool, capture: isize) -> bool {
    const MICROPHONE: isize = 1;
    main_frame
        && capture == MICROPHONE
        && origin.starts_with("http://127.0.0.1:")
        && page.strip_prefix(origin).is_some_and(|rest| rest.is_empty() || rest.starts_with(['/', '?', '#']))
}

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::{CStr, c_char, c_int, c_void};
    use std::sync::OnceLock;

    use super::{EditAction, leaves_app, may_record, opens_outside};
    use block2::Block;
    use gpui::Window;
    use objc2::encode::{Encode, Encoding};
    use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
    use objc2::{msg_send, sel};
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSString, NSURL, NSURLRequest};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};

    // Hard symbol references into WebKit.framework so `-dead_strip_dylibs` / release LTO
    // can never drop LC_LOAD_DYLIB for WebKit.framework.
    #[link(name = "WebKit", kind = "framework")]
    unsafe extern "C" {
        #[link_name = "OBJC_CLASS_$_WKWebView"]
        static OBJC_CLASS_WK_WEB_VIEW: c_void;
        #[link_name = "OBJC_CLASS_$_WKWebViewConfiguration"]
        static OBJC_CLASS_WK_WEB_VIEW_CONFIGURATION: c_void;
    }

    #[link(name = "AppKit", kind = "framework")]
    unsafe extern "C" {}

    unsafe extern "C" {
        fn dlopen(filename: *const c_char, flag: c_int) -> *mut c_void;
    }

    /// A block argument left out.
    #[repr(transparent)]
    struct NoBlock(*const c_void);
    unsafe impl Encode for NoBlock {
        const ENCODING: Encoding = Encoding::Block;
    }

    /// What the page puts before a new title for the window.
    const WINDOW_TITLE_PREFIX: &str = "title:";
    /// ⌘. as the page would have got it.
    const PRESS_COMMAND_PERIOD: &str = "(document.activeElement||document.body).dispatchEvent(new KeyboardEvent('keydown',{key:'.',code:'Period',metaKey:true,bubbles:true,cancelable:true}))";

    const KEY_CODE_PERIOD: u16 = 47;
    const RTLD_LAZY: c_int = 0x1;
    const RTLD_GLOBAL: c_int = 0x8;
    const NS_VIEW_WIDTH_SIZABLE: usize = 1 << 1;
    const NS_VIEW_HEIGHT_SIZABLE: usize = 1 << 4;
    const NS_EVENT_MODIFIER_FLAG_SHIFT: usize = 1 << 17;
    const NS_EVENT_MODIFIER_FLAG_CONTROL: usize = 1 << 18;
    const NS_EVENT_MODIFIER_FLAG_OPTION: usize = 1 << 19;
    const NS_EVENT_MODIFIER_FLAG_COMMAND: usize = 1 << 20;
    const NS_EVENT_MODIFIER_DEVICE_INDEPENDENT_MASK: usize = 0xffff_0000;

    fn selector_for_edit(action: EditAction) -> Sel {
        match action {
            EditAction::Undo => sel!(undo:),
            EditAction::Redo => sel!(redo:),
            EditAction::Cut => sel!(cut:),
            EditAction::Copy => sel!(copy:),
            EditAction::Paste => sel!(paste:),
            EditAction::SelectAll => sel!(selectAll:),
        }
    }

    unsafe fn find_window_responder(window: *mut AnyObject, action_sel: Sel) -> *mut AnyObject {
        // Walk only from `window.firstResponder` up to `window` itself. Never pass `to: nil` to
        // `NSApplication::sendAction:to:from:`, because GPUI's application delegate implements edit
        // selectors via `handle_menu_item` where a nil sender defaults to menu tag 0 (`Quit`).
        unsafe {
            let mut current: *mut AnyObject = msg_send![window, firstResponder];
            let mut hops = 0usize;
            while !current.is_null() && hops < 64 {
                let responds: Bool = msg_send![current, respondsToSelector: action_sel];
                if responds.as_bool() {
                    return current;
                }
                if std::ptr::eq(current, window) {
                    break;
                }
                current = msg_send![current, nextResponder];
                hops += 1;
            }
            let window_responds: Bool = msg_send![window, respondsToSelector: action_sel];
            if window_responds.as_bool() {
                window
            } else {
                std::ptr::null_mut()
            }
        }
    }

    unsafe fn press_command_period_in(web_view: *mut AnyObject) {
        unsafe {
            let script = NSString::from_str(PRESS_COMMAND_PERIOD);
            let _: () = msg_send![web_view, evaluateJavaScript: &*script, completionHandler: NoBlock(std::ptr::null())];
        }
    }

    unsafe fn find_web_view(view: *mut AnyObject) -> *mut AnyObject {
        unsafe {
            if view.is_null() {
                return view;
            }
            let is_web_view: Bool = msg_send![view, isKindOfClass: bosun_webview_class()];
            if is_web_view.as_bool() {
                return view;
            }
            let children: *mut AnyObject = msg_send![view, subviews];
            let count: usize = msg_send![children, count];
            for index in 0..count {
                let child: *mut AnyObject = msg_send![children, objectAtIndex: index];
                let found = find_web_view(child);
                if !found.is_null() {
                    return found;
                }
            }
            std::ptr::null_mut()
        }
    }

    /// For the menu item: AppKit matches a menu's keys also while an input method is on.
    pub fn press_command_period() {
        unsafe {
            let Some(app_cls) = AnyClass::get(c"NSApplication") else { return };
            let shared_app: *mut AnyObject = msg_send![app_cls, sharedApplication];
            if shared_app.is_null() {
                return;
            }
            let window: *mut AnyObject = msg_send![shared_app, mainWindow];
            if window.is_null() {
                return;
            }
            let content: *mut AnyObject = msg_send![window, contentView];
            let web_view = find_web_view(content);
            if !web_view.is_null() {
                press_command_period_in(web_view);
            }
        }
    }

    pub fn dispatch_edit_action(action: EditAction) -> bool {
        unsafe {
            let Some(app_cls) = AnyClass::get(c"NSApplication") else {
                return false;
            };
            let shared_app: *mut AnyObject = msg_send![app_cls, sharedApplication];
            if shared_app.is_null() {
                return false;
            }
            let mut window: *mut AnyObject = msg_send![shared_app, keyWindow];
            if window.is_null() {
                window = msg_send![shared_app, mainWindow];
            }
            if window.is_null() {
                return false;
            }
            let action_sel = selector_for_edit(action);
            let target = find_window_responder(window, action_sel);
            if target.is_null() {
                return false;
            }
            let nil: *mut AnyObject = std::ptr::null_mut();
            let handled: Bool = msg_send![
                shared_app,
                sendAction: action_sel,
                to: target,
                from: nil
            ];
            handled.as_bool()
        }
    }

    fn bosun_webview_class() -> &'static AnyClass {
        static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
        CLASS.get_or_init(|| {
            let superclass = AnyClass::get(c"WKWebView").expect("WKWebView class available");
            let mut builder = ClassBuilder::new(c"BosunWKWebView", superclass)
                .expect("BosunWKWebView class name unique");
            unsafe {
                builder.add_method(
                    sel!(performKeyEquivalent:),
                    on_perform_key_equivalent
                        as extern "C" fn(*mut AnyObject, Sel, *mut AnyObject) -> Bool,
                );
            }
            builder.register()
        })
    }

    extern "C" fn on_perform_key_equivalent(
        this: *mut AnyObject,
        _cmd: Sel,
        event: *mut AnyObject,
    ) -> Bool {
        unsafe {
            if !event.is_null() {
                let flags: usize = msg_send![event, modifierFlags];
                let masked = flags & NS_EVENT_MODIFIER_DEVICE_INDEPENDENT_MASK;
                let has_cmd = (masked & NS_EVENT_MODIFIER_FLAG_COMMAND) != 0;
                let has_shift = (masked & NS_EVENT_MODIFIER_FLAG_SHIFT) != 0;
                let has_ctrl_or_opt =
                    (masked & (NS_EVENT_MODIFIER_FLAG_CONTROL | NS_EVENT_MODIFIER_FLAG_OPTION))
                        != 0;
                if has_cmd && !has_ctrl_or_opt {
                    let chars: *mut AnyObject = msg_send![event, charactersIgnoringModifiers];
                    if !chars.is_null() {
                        let utf8: *const c_char = msg_send![chars, UTF8String];
                        if !utf8.is_null() {
                            let key = CStr::from_ptr(utf8).to_string_lossy();
                            if !has_shift && key.eq_ignore_ascii_case("q") {
                                if let Some(app_cls) = AnyClass::get(c"NSApplication") {
                                    let shared_app: *mut AnyObject =
                                        msg_send![app_cls, sharedApplication];
                                    if !shared_app.is_null() {
                                        let nil: *mut AnyObject = std::ptr::null_mut();
                                        let _: () = msg_send![shared_app, terminate: nil];
                                        return Bool::YES;
                                    }
                                }
                            }
                            // AppKit turns ⌘. into "cancel", which never reaches the page.
                            // A Chinese input method types 。 with this key, or nothing.
                            let key_code: u16 = msg_send![event, keyCode];
                            let is_period = key == "."
                                || (key_code == KEY_CODE_PERIOD && !key.bytes().any(|b| b.is_ascii_graphic()));
                            if !has_shift && is_period {
                                press_command_period_in(this);
                                return Bool::YES;
                            }
                            let edit_action = match (has_shift, key.to_ascii_lowercase().as_str()) {
                                (false, "a") => Some(EditAction::SelectAll),
                                (false, "c") => Some(EditAction::Copy),
                                (false, "v") => Some(EditAction::Paste),
                                (false, "x") => Some(EditAction::Cut),
                                (false, "z") => Some(EditAction::Undo),
                                (true, "z") => Some(EditAction::Redo),
                                _ => None,
                            };
                            if let Some(action) = edit_action
                                && dispatch_edit_action(action)
                            {
                                return Bool::YES;
                            }
                        }
                    }
                }
            }
            let superclass = AnyClass::get(c"WKWebView").expect("WKWebView class available");
            msg_send![super(this, superclass), performKeyEquivalent: event]
        }
    }

    /// Ensures `WebKit.framework` is linked and loaded at runtime.
    pub fn ensure_webkit_loaded() -> bool {
        unsafe {
            // Read addresses of the hard-linked WebKit ObjC class symbols so the linker retains them.
            let wk_view_sym = std::ptr::addr_of!(OBJC_CLASS_WK_WEB_VIEW);
            let wk_cfg_sym = std::ptr::addr_of!(OBJC_CLASS_WK_WEB_VIEW_CONFIGURATION);
            std::hint::black_box((wk_view_sym, wk_cfg_sym));

            if AnyClass::get(c"WKWebView").is_none()
                || AnyClass::get(c"WKWebViewConfiguration").is_none()
            {
                let path = c"/System/Library/Frameworks/WebKit.framework/WebKit";
                let _ = dlopen(path.as_ptr(), RTLD_LAZY | RTLD_GLOBAL);
            }
        }
        AnyClass::get(c"WKWebView").is_some()
            && AnyClass::get(c"WKWebViewConfiguration").is_some()
    }

    fn bridge_delegate_class() -> &'static AnyClass {
        static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
        CLASS.get_or_init(|| {
            let superclass = AnyClass::get(c"NSObject").expect("NSObject class available");
            let mut builder = ClassBuilder::new(c"BosunWKBridgeDelegate", superclass)
                .expect("BosunWKBridgeDelegate class name unique");
            unsafe {
                builder.add_method(
                    sel!(userContentController:didReceiveScriptMessage:),
                    on_script_message
                        as extern "C" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject),
                );
                builder.add_method(
                    sel!(webView:didFailNavigation:withError:),
                    on_nav_failed
                        as extern "C" fn(
                            *mut AnyObject,
                            Sel,
                            *mut AnyObject,
                            *mut AnyObject,
                            *mut AnyObject,
                        ),
                );
                builder.add_method(
                    sel!(webView:didFailProvisionalNavigation:withError:),
                    on_nav_failed
                        as extern "C" fn(
                            *mut AnyObject,
                            Sel,
                            *mut AnyObject,
                            *mut AnyObject,
                            *mut AnyObject,
                        ),
                );
                builder.add_method(
                    sel!(webViewWebContentProcessDidTerminate:),
                    on_web_content_terminated
                        as extern "C" fn(*mut AnyObject, Sel, *mut AnyObject),
                );
                builder.add_method(
                    sel!(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:),
                    on_new_window
                        as extern "C" fn(
                            *mut AnyObject,
                            Sel,
                            *mut AnyObject,
                            *mut AnyObject,
                            *mut AnyObject,
                            *mut AnyObject,
                        ) -> *mut AnyObject,
                );
                builder.add_method(
                    sel!(webView:decidePolicyForNavigationAction:decisionHandler:),
                    on_navigation
                        as extern "C" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject, *mut Block<dyn Fn(isize)>),
                );
                builder.add_method(
                    sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:),
                    on_media_capture
                        as extern "C" fn(
                            *mut AnyObject,
                            Sel,
                            *mut AnyObject,
                            *mut AnyObject,
                            *mut AnyObject,
                            isize,
                            *mut Block<dyn Fn(isize)>,
                        ),
                );
            }
            builder.register()
        })
    }

    unsafe fn address_of(url: *mut AnyObject) -> Option<String> {
        unsafe {
            if url.is_null() {
                return None;
            }
            text_of(msg_send![url, absoluteString])
        }
    }

    unsafe fn text_of(text: *mut AnyObject) -> Option<String> {
        unsafe {
            if text.is_null() {
                return None;
            }
            let utf8: *const c_char = msg_send![text, UTF8String];
            (!utf8.is_null()).then(|| CStr::from_ptr(utf8).to_string_lossy().into_owned())
        }
    }

    unsafe fn target_of(action: *mut AnyObject) -> *mut AnyObject {
        unsafe {
            if action.is_null() {
                return action;
            }
            let request: *mut AnyObject = msg_send![action, request];
            if request.is_null() { request } else { msg_send![request, URL] }
        }
    }

    unsafe fn open_outside(url: *mut AnyObject) {
        unsafe {
            let Some(cls) = AnyClass::get(c"NSWorkspace") else { return };
            let workspace: *mut AnyObject = msg_send![cls, sharedWorkspace];
            if !workspace.is_null() {
                let _: Bool = msg_send![workspace, openURL: url];
            }
        }
    }

    /// A link with `target="_blank"`, or `window.open`. The app has one window, so the browser opens it.
    extern "C" fn on_new_window(
        _this: *mut AnyObject,
        _cmd: Sel,
        _webview: *mut AnyObject,
        _configuration: *mut AnyObject,
        action: *mut AnyObject,
        _features: *mut AnyObject,
    ) -> *mut AnyObject {
        unsafe {
            let url = target_of(action);
            if address_of(url).is_some_and(|address| opens_outside(&address)) {
                open_outside(url);
            }
        }
        std::ptr::null_mut()
    }

    /// Keeps the app in its window, also for "Open Link" in the menu of a link.
    extern "C" fn on_navigation(
        _this: *mut AnyObject,
        _cmd: Sel,
        webview: *mut AnyObject,
        action: *mut AnyObject,
        decide: *mut Block<dyn Fn(isize)>,
    ) {
        const CANCEL: isize = 0;
        const ALLOW: isize = 1;
        unsafe {
            let frame: *mut AnyObject = if action.is_null() { action } else { msg_send![action, targetFrame] };
            let main = !frame.is_null() && {
                let main: Bool = msg_send![frame, isMainFrame];
                main.as_bool()
            };
            let mut policy = ALLOW;
            if main && !webview.is_null() {
                let url = target_of(action);
                let here: *mut AnyObject = msg_send![webview, URL];
                if let (Some(from), Some(to)) = (address_of(here), address_of(url))
                    && leaves_app(&from, &to)
                {
                    open_outside(url);
                    policy = CANCEL;
                }
            }
            if let Some(decide) = decide.as_ref() {
                decide.call((policy,));
            }
        }
    }

    /// Voice input records in the page.
    extern "C" fn on_media_capture(
        _this: *mut AnyObject,
        _cmd: Sel,
        webview: *mut AnyObject,
        origin: *mut AnyObject,
        frame: *mut AnyObject,
        capture: isize,
        decide: *mut Block<dyn Fn(isize)>,
    ) {
        const GRANT: isize = 1;
        const DENY: isize = 2;
        unsafe {
            let allowed = !webview.is_null() && !origin.is_null() && !frame.is_null() && {
                let main: Bool = msg_send![frame, isMainFrame];
                let port: isize = msg_send![origin, port];
                match (address_of(msg_send![webview, URL]), text_of(msg_send![origin, protocol]), text_of(msg_send![origin, host])) {
                    (Some(page), Some(scheme), Some(host)) => {
                        may_record(&page, &format!("{scheme}://{host}:{port}"), main.as_bool(), capture)
                    }
                    _ => false,
                }
            };
            if let Some(decide) = decide.as_ref() {
                decide.call((if allowed { GRANT } else { DENY },));
            }
        }
    }

    extern "C" fn on_script_message(
        _this: *mut AnyObject,
        _cmd: Sel,
        _controller: *mut AnyObject,
        message: *mut AnyObject,
    ) {
        if message.is_null() {
            return;
        }
        unsafe {
            let body: *mut AnyObject = msg_send![message, body];
            if body.is_null() {
                return;
            }
            let ns_str_cls = AnyClass::get(c"NSString");
            let is_str = ns_str_cls.is_some_and(|cls| {
                let ok: Bool = msg_send![body, isKindOfClass: cls];
                ok.as_bool()
            });
            if !is_str {
                return;
            }
            let utf8: *const c_char = msg_send![body, UTF8String];
            if utf8.is_null() {
                return;
            }
            let action = CStr::from_ptr(utf8).to_string_lossy();
            let webview: *mut AnyObject = msg_send![message, webView];
            if webview.is_null() {
                return;
            }
            let ns_window: *mut AnyObject = msg_send![webview, window];
            if ns_window.is_null() {
                return;
            }
            match action.as_ref() {
                "startDrag" => {
                    if let Some(app_cls) = AnyClass::get(c"NSApplication") {
                        let shared_app: *mut AnyObject = msg_send![app_cls, sharedApplication];
                        if !shared_app.is_null() {
                            let current_event: *mut AnyObject = msg_send![shared_app, currentEvent];
                            if !current_event.is_null() {
                                let _: () =
                                    msg_send![ns_window, performWindowDragWithEvent: current_event];
                            }
                        }
                    }
                }
                named if named.starts_with(WINDOW_TITLE_PREFIX) => {
                    let title = NSString::from_str(&named[WINDOW_TITLE_PREFIX.len()..]);
                    let _: () = msg_send![ns_window, setTitle: &*title];
                }
                "zoom" => {
                    let nil: *mut AnyObject = std::ptr::null_mut();
                    let _: () = msg_send![ns_window, performZoom: nil];
                }
                "quit" => {
                    if let Some(app_cls) = AnyClass::get(c"NSApplication") {
                        let shared_app: *mut AnyObject = msg_send![app_cls, sharedApplication];
                        if !shared_app.is_null() {
                            let nil: *mut AnyObject = std::ptr::null_mut();
                            let _: () = msg_send![shared_app, terminate: nil];
                        }
                    }
                }
                _ => {}
            }
        }
    }

    extern "C" fn on_web_content_terminated(
        _this: *mut AnyObject,
        _cmd: Sel,
        webview: *mut AnyObject,
    ) {
        if webview.is_null() {
            return;
        }
        unsafe {
            eprintln!("Bosun Desktop WKWebView content process terminated; reloading cleanly");
            let _: *mut AnyObject = msg_send![webview, reload];
        }
    }

    extern "C" fn on_nav_failed(
        _this: *mut AnyObject,
        _cmd: Sel,
        _webview: *mut AnyObject,
        _navigation: *mut AnyObject,
        error: *mut AnyObject,
    ) {
        if error.is_null() {
            return;
        }
        unsafe {
            let desc: *mut AnyObject = msg_send![error, localizedDescription];
            if !desc.is_null() {
                let utf8: *const c_char = msg_send![desc, UTF8String];
                if !utf8.is_null() {
                    let text = CStr::from_ptr(utf8).to_string_lossy();
                    eprintln!("Bosun Desktop WKWebView navigation error: {text}");
                }
            }
        }
    }

    pub struct DesktopWebView {
        webview: *mut AnyObject,
        delegate: *mut AnyObject,
    }

    impl DesktopWebView {
        pub fn attach(window: &mut Window, url: &str, top_inset_px: f64) -> Result<Self, String> {
            if !ensure_webkit_loaded() {
                return Err("WebKit.framework could not be loaded (WKWebView unavailable)".to_owned());
            }

            let handle = HasWindowHandle::window_handle(window)
                .map_err(|e| format!("failed to obtain native window handle: {e}"))?;
            let ns_view_ptr: *mut AnyObject = match handle.as_raw() {
                RawWindowHandle::AppKit(appkit) => appkit.ns_view.as_ptr().cast(),
                other => return Err(format!("expected AppKit window handle, got {other:?}")),
            };
            if ns_view_ptr.is_null() {
                return Err("AppKit ns_view handle was null".to_owned());
            }

            let wk_cfg_cls = AnyClass::get(c"WKWebViewConfiguration")
                .ok_or_else(|| "WKWebViewConfiguration class unavailable".to_owned())?;
            let wk_view_cls = bosun_webview_class();

            let ns_url_str = NSString::from_str(url);
            let ns_url = NSURL::URLWithString(&ns_url_str)
                .ok_or_else(|| format!("invalid loopback webview url: {url}"))?;
            let request = NSURLRequest::requestWithURL(&ns_url);

            unsafe {
                let bounds: NSRect = msg_send![ns_view_ptr, bounds];
                let flipped: Bool = msg_send![ns_view_ptr, isFlipped];
                let frame = compute_frame(bounds, flipped.as_bool(), top_inset_px);

                let cfg_alloc: *mut AnyObject = msg_send![wk_cfg_cls, alloc];
                let cfg: *mut AnyObject = msg_send![cfg_alloc, init];
                if cfg.is_null() {
                    return Err("failed to allocate WKWebViewConfiguration".to_owned());
                }

                // Explicitly attach persistent default website data store (non-ephemeral).
                if let Some(data_store_cls) = AnyClass::get(c"WKWebsiteDataStore") {
                    let default_store: *mut AnyObject = msg_send![data_store_cls, defaultDataStore];
                    if !default_store.is_null() {
                        let _: () = msg_send![cfg, setWebsiteDataStore: default_store];
                    }
                }

                let delegate_cls = bridge_delegate_class();
                let del_alloc: *mut AnyObject = msg_send![delegate_cls, alloc];
                let delegate: *mut AnyObject = msg_send![del_alloc, init];
                if !delegate.is_null() {
                    let ucc: *mut AnyObject = msg_send![cfg, userContentController];
                    if !ucc.is_null() {
                        let handler_name = NSString::from_str("bosunWindow");
                        let name_ptr: *const NSString = &*handler_name;
                        let _: () = msg_send![ucc, addScriptMessageHandler: delegate, name: name_ptr];
                    }
                }

                let wv_alloc: *mut AnyObject = msg_send![wk_view_cls, alloc];
                let webview: *mut AnyObject =
                    msg_send![wv_alloc, initWithFrame: frame, configuration: cfg];
                let _: () = msg_send![cfg, release];
                if webview.is_null() {
                    if !delegate.is_null() {
                        let _: () = msg_send![delegate, release];
                    }
                    return Err("failed to initialize WKWebView".to_owned());
                }

                // Transparent WebView background so dark/light themes never flash white on startup.
                if let Some(ns_number_cls) = AnyClass::get(c"NSNumber") {
                    let no_num: *mut AnyObject = msg_send![ns_number_cls, numberWithBool: Bool::NO];
                    let key = NSString::from_str("drawsBackground");
                    let key_ptr: *const NSString = &*key;
                    let _: () = msg_send![webview, setValue: no_num, forKey: key_ptr];
                }

                if !delegate.is_null() {
                    let _: () = msg_send![webview, setNavigationDelegate: delegate];
                    // Without one, WebKit drops every link that asks for a new window.
                    let _: () = msg_send![webview, setUIDelegate: delegate];
                }

                let mask: usize = NS_VIEW_WIDTH_SIZABLE | NS_VIEW_HEIGHT_SIZABLE;
                let _: () = msg_send![webview, setAutoresizingMask: mask];
                let _: () = msg_send![ns_view_ptr, addSubview: webview];
                let req_ptr: *const NSURLRequest = &*request;
                let _: *mut AnyObject = msg_send![webview, loadRequest: req_ptr];

                Ok(Self { webview, delegate })
            }
        }

        pub fn set_visible(&self, visible: bool) {
            if self.webview.is_null() {
                return;
            }
            unsafe {
                let hidden = Bool::new(!visible);
                let _: () = msg_send![self.webview, setHidden: hidden];
            }
        }

        pub fn reload(&self) {
            if self.webview.is_null() {
                return;
            }
            unsafe {
                let _: *mut AnyObject = msg_send![self.webview, reload];
            }
        }

        pub fn sync_frame(&self, window: &mut Window, top_inset_px: f64) {
            if self.webview.is_null() {
                return;
            }
            let Ok(handle) = HasWindowHandle::window_handle(window) else {
                return;
            };
            let RawWindowHandle::AppKit(appkit) = handle.as_raw() else {
                return;
            };
            let ns_view_ptr: *mut AnyObject = appkit.ns_view.as_ptr().cast();
            if ns_view_ptr.is_null() {
                return;
            }
            unsafe {
                let bounds: NSRect = msg_send![ns_view_ptr, bounds];
                let flipped: Bool = msg_send![ns_view_ptr, isFlipped];
                let frame = compute_frame(bounds, flipped.as_bool(), top_inset_px);
                let _: () = msg_send![self.webview, setFrame: frame];
            }
        }
    }

    impl Drop for DesktopWebView {
        fn drop(&mut self) {
            unsafe {
                if !self.webview.is_null() {
                    let nil: *mut AnyObject = std::ptr::null_mut();
                    let _: () = msg_send![self.webview, setNavigationDelegate: nil];
                    let _: () = msg_send![self.webview, setUIDelegate: nil];
                    let cfg: *mut AnyObject = msg_send![self.webview, configuration];
                    if !cfg.is_null() {
                        let ucc: *mut AnyObject = msg_send![cfg, userContentController];
                        if !ucc.is_null() {
                            let handler_name = NSString::from_str("bosunWindow");
                            let name_ptr: *const NSString = &*handler_name;
                            let _: () = msg_send![ucc, removeScriptMessageHandlerForName: name_ptr];
                        }
                    }
                    let _: () = msg_send![self.webview, removeFromSuperview];
                    let _: () = msg_send![self.webview, release];
                    self.webview = std::ptr::null_mut();
                }
                if !self.delegate.is_null() {
                    let _: () = msg_send![self.delegate, release];
                    self.delegate = std::ptr::null_mut();
                }
            }
        }
    }

    fn compute_frame(bounds: NSRect, flipped: bool, top_inset_px: f64) -> NSRect {
        let height = (bounds.size.height - top_inset_px).max(0.0);
        let y = if flipped { top_inset_px } else { 0.0 };
        NSRect::new(
            NSPoint::new(0.0, y),
            NSSize::new(bounds.size.width.max(0.0), height),
        )
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::EditAction;
    use gpui::Window;

    pub fn ensure_webkit_loaded() -> bool {
        false
    }

    pub fn dispatch_edit_action(_action: EditAction) -> bool {
        false
    }

    pub fn press_command_period() {}

    pub struct DesktopWebView;

    impl DesktopWebView {
        pub fn attach(_window: &mut Window, _url: &str, _top_inset_px: f64) -> Result<Self, String> {
            Err("embedded WKWebView is macOS-only".to_owned())
        }

        pub fn set_visible(&self, _visible: bool) {}
        pub fn reload(&self) {}
        pub fn sync_frame(&self, _window: &mut Window, _top_inset_px: f64) {}
    }
}

pub use imp::{DesktopWebView, dispatch_edit_action, ensure_webkit_loaded, press_command_period};

pub fn attach_desktop_webview(
    window: &mut Window,
    url: &str,
    top_inset_px: f64,
) -> Result<DesktopWebView, String> {
    DesktopWebView::attach(window, url, top_inset_px)
}

#[cfg(test)]
mod link_tests {
    use super::{leaves_app, may_record, opens_outside};

    #[test]
    fn only_web_and_mail_addresses_open_outside() {
        for url in ["https://www.cwl.gov.cn/", "HTTP://example.com/a?b#c", "http://localhost:3000", "mailto:a@example.com"] {
            assert!(opens_outside(url), "{url}");
        }
        for url in ["", "about:blank", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "blob:http://127.0.0.1/x",
            "bosun://thread/a", "ssh://host", "https:///x", "https://", "mailto:"]
        {
            assert!(!opens_outside(url), "{url}");
        }
    }

    #[test]
    fn the_app_stays_in_its_window() {
        let app = "http://127.0.0.1:49152/#/thread/a";
        assert!(leaves_app(app, "https://www.cwl.gov.cn/"));
        assert!(leaves_app(app, "http://127.0.0.1:3000/"));
        assert!(leaves_app(app, "mailto:a@example.com"));
        assert!(!leaves_app(app, "http://127.0.0.1:49152/?reload"));
        assert!(!leaves_app(app, "blob:http://127.0.0.1:49152/x"));
        // The first page of the window.
        assert!(!leaves_app("", "http://127.0.0.1:49152/"));
        assert!(!leaves_app("about:blank", "http://127.0.0.1:49152/"));
    }

    #[test]
    fn only_the_page_of_the_app_may_record() {
        let (page, origin) = ("http://127.0.0.1:49152/", "http://127.0.0.1:49152");
        assert!(may_record(page, origin, true, 1));
        assert!(may_record("http://127.0.0.1:49152", origin, true, 1));
        // The camera, alone or with the microphone, and a frame inside the page.
        assert!(!may_record(page, origin, true, 0));
        assert!(!may_record(page, origin, true, 2));
        assert!(!may_record(page, origin, false, 1));
        for other in ["http://127.0.0.1:4915", "http://127.0.0.1:3000", "https://example.com", "", "://:0"] {
            assert!(!may_record(page, other, true, 1), "{other}");
        }
        assert!(!may_record("https://example.com/", "https://example.com", true, 1));
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use crate::app::{
        CopyAction, CutAction, PasteAction, QuitAppAction, RedoAction, SelectAllAction, SwitchModelAction,
        UndoAction, macos_global_key_bindings,
    };
    use gpui::{Action, Keystroke};
    use objc2::runtime::{AnyClass, Bool};
    use objc2::{msg_send, sel};

    #[test]
    fn webkit_framework_classes_resolve_on_macos() {
        assert!(
            ensure_webkit_loaded(),
            "WKWebView and WKWebViewConfiguration must resolve at runtime on macOS"
        );
    }

    #[test]
    fn macos_edit_and_quit_keybindings_register_exact_shortcuts_without_hijacking_web_keys() {
        let bindings = macos_global_key_bindings();
        let expected: Vec<(&str, &str)> = vec![
            ("cmd-q", QuitAppAction.name()),
            ("cmd-z", UndoAction.name()),
            ("cmd-shift-z", RedoAction.name()),
            ("cmd-x", CutAction.name()),
            ("cmd-c", CopyAction.name()),
            ("cmd-v", PasteAction.name()),
            ("cmd-a", SelectAllAction.name()),
            ("cmd-.", SwitchModelAction.name()),
        ];
        assert_eq!(bindings.len(), expected.len());
        for (binding, (spec, action_name)) in bindings.iter().zip(expected.iter()) {
            let parsed = Keystroke::parse(spec).expect("valid macOS keystroke spec");
            assert_eq!(binding.keystrokes().len(), 1);
            let bound = &binding.keystrokes()[0];
            assert_eq!(bound.key(), parsed.key.as_str());
            assert_eq!(*bound.modifiers(), parsed.modifiers);
            assert_eq!(binding.action().name(), *action_name);
            assert!(
                binding.predicate().is_none(),
                "macOS menu shortcut {spec} must be global so menu equivalents and WKWebView focus both resolve it"
            );
        }

        // Verify Bosun Web shortcuts remain unbound globally on macOS so WKWebView receives them cleanly.
        for web_spec in ["cmd-k", "cmd-n", "cmd-shift-a", "cmd-b", "cmd-,"] {
            let ks = Keystroke::parse(web_spec).expect("valid web shortcut spec");
            assert!(
                bindings.iter().all(|b| {
                    b.keystrokes().len() != 1
                        || b.keystrokes()[0].key() != ks.key.as_str()
                        || *b.keystrokes()[0].modifiers() != ks.modifiers
                }),
                "web shortcut {web_spec} must not be intercepted by macOS global bindings"
            );
        }
    }

    #[test]
    fn macos_edit_selectors_resolve_on_wkwebview_and_nswindow_and_noop_without_window() {
        assert!(ensure_webkit_loaded());
        let wk_cls = AnyClass::get(c"WKWebView").expect("WKWebView class");
        let win_cls = AnyClass::get(c"NSWindow").expect("NSWindow class");
        unsafe {
            for sel_item in [sel!(cut:), sel!(copy:), sel!(paste:), sel!(selectAll:)] {
                let responds: Bool = msg_send![wk_cls, instancesRespondToSelector: sel_item];
                assert!(responds.as_bool(), "WKWebView must respond to {sel_item:?}");
            }
            for sel_item in [sel!(undo:), sel!(redo:)] {
                let responds: Bool = msg_send![win_cls, instancesRespondToSelector: sel_item];
                assert!(responds.as_bool(), "NSWindow must respond to {sel_item:?}");
            }
        }
        // Without a key/main NSWindow in headless tests, dispatch_edit_action returns false cleanly
        // and never falls through to NSApplication delegate.
        for action in [
            EditAction::Undo,
            EditAction::Redo,
            EditAction::Cut,
            EditAction::Copy,
            EditAction::Paste,
            EditAction::SelectAll,
        ] {
            assert!(!dispatch_edit_action(action));
        }
    }
}

use nsh_core::prelude::*;
use zeroize::Zeroizing;

#[cfg(any(target_os = "macos", target_os = "linux", target_os = "ios"))]
use std::{io, io::Write, path::Path};

#[cfg(any(target_os = "macos", target_os = "linux"))]
use nsh_core::file_dialog::SaveDialog;

// Match BSB0's plaintext limit, including attachments originating outside the composer.
const MAX_BYTES: usize = 64 * 1024 * 1024;

#[native_module("bosun/attachment-export")]
fn native(registry: &mut Registry) {
    registry.module::<AttachmentExport>();
}

mod paste;
use paste::PastedFile;

/// Native clipboard import and local export for composer attachments.
#[module]
pub struct AttachmentExport;

#[module(name = "attachmentExport")]
impl AttachmentExport {
    /// Read only a local file still on the system clipboard. A copied path in plain text never grants access.
    pub fn read_pasted_file(uri: String) -> Result<Later<PastedFile>, String> {
        Ok(Later::new(async move {
            let path = paste::clipboard_path(&uri, &clipboard_files().await)
                .ok_or_else(|| "Clipboard file unavailable".to_owned())?;
            blocking(move || paste::read(&path))
                .await
                .map_err(|_| "Could not read pasted file".to_owned())?
                .map_err(|_| "Could not read pasted file".to_owned())
        }))
    }

    /// Print a recovery code through the native macOS print dialog.
    /// Cancellation (or a print operation that fails) resolves to false.
    pub fn print_recovery_code(code: String) -> Result<Later<bool>, String> {
        let code = Zeroizing::new(code);
        if !valid_recovery_code(&code) {
            return Err("Invalid recovery code format".into());
        }

        #[cfg(target_os = "macos")]
        return Ok(Later::new(async move {
            run_on_main_thread(move || print_recovery_code_macos(&code))
                .await
                .map_err(|_| "Could not open the print dialog".to_owned())?
        }));

        #[cfg(not(target_os = "macos"))]
        Err("Recovery code printing is only available on macOS".into())
    }

    /// Ask the user where to save verified bytes. Cancellation resolves to false.
    pub fn save(name: String, bytes: Vec<u8>) -> Result<Later<bool>, String> {
        let bytes = Zeroizing::new(bytes);
        if bytes.len() > MAX_BYTES {
            return Err("Attachment exceeds the export limit".into());
        }

        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return Ok(Later::new(async move {
            let selected = pick_save_path(SaveDialog::new().file_name(suggested_name(&name)))
                .await
                .map_err(|_| "Could not open the save dialog".to_owned())?;
            let Some(path) = selected else {
                return Ok(false);
            };
            blocking(move || write_attachment(&path, &bytes))
                .await
                .map_err(|_| "Could not save the attachment".to_owned())?
                // The io error kind (permission denied, not found, ...) is not secret and tells why.
                .map_err(|error| format!("Could not save the attachment: {}", error.kind()))?;
            Ok::<_, String>(true)
        }));

        #[cfg(target_os = "android")]
        return Ok(Later::new(async move {
            blocking(move || {
                bosun_credentials::android_save_attachment(suggested_name(&name), &bytes)
            })
            .await
            .map_err(|_| "Could not save the attachment".to_owned())?
            .map_err(|_| "Could not save the attachment".to_owned())
        }));

        #[cfg(target_os = "ios")]
        return Ok(Later::new(async move {
            blocking(move || ios::present_export_sheet(suggested_name(&name), &bytes))
                .await
                .map_err(|_| "Could not share or save the attachment".to_owned())?
        }));

        #[cfg(not(any(
            target_os = "macos",
            target_os = "linux",
            target_os = "android",
            target_os = "ios"
        )))]
        {
            let _ = name;
            Err("Attachment export is not available on this platform".into())
        }
    }
}

fn valid_recovery_code(code: &str) -> bool {
    code.len() == 39
        && code.bytes().enumerate().all(|(index, byte)| {
            if index % 5 == 4 {
                byte == b'-'
            } else {
                byte.is_ascii_uppercase() || byte.is_ascii_digit()
            }
        })
}

#[cfg(target_os = "macos")]
fn print_recovery_code_macos(code: &str) -> Result<bool, String> {
    use objc2::{MainThreadMarker, MainThreadOnly, rc::autoreleasepool};
    use objc2_app_kit::{
        NSColor, NSFont, NSPrintInfo, NSPrintOperation, NSPrintingPaginationMode, NSTextView,
    };
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};

    let mtm = MainThreadMarker::new()
        .ok_or_else(|| "Printing requires the macOS main thread".to_owned())?;
    // The modal print panel can process another request while it is open.
    if NSPrintOperation::currentOperation(mtm).is_some() {
        return Err("Another print operation is already in progress".into());
    }

    autoreleasepool(|_| {
        // Keep the document in memory: no temporary plaintext file or subprocess.
        let document = Zeroizing::new(format!(
            "Bosun recovery code\n\n{code}\n\n\
             Keep this code in a safe place.\n\
             Anyone with it can recover your account."
        ));
        let view = NSTextView::initWithFrame(
            NSTextView::alloc(mtm),
            NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(500.0, 200.0)),
        );
        view.setRichText(false);
        view.setEditable(false);
        view.setSelectable(false);
        view.setDrawsBackground(false);
        view.setFont(Some(&NSFont::monospacedSystemFontOfSize_weight(14.0, 0.0)));
        view.setTextColor(Some(&NSColor::blackColor()));
        view.setString(&NSString::from_str(&document));

        let info = NSPrintInfo::new();
        info.setLeftMargin(36.0);
        info.setRightMargin(36.0);
        info.setTopMargin(36.0);
        info.setBottomMargin(36.0);
        info.setHorizontallyCentered(false);
        info.setVerticallyCentered(false);
        info.setHorizontalPagination(NSPrintingPaginationMode::Fit);
        let operation = NSPrintOperation::printOperationWithView_printInfo(&view, &info);
        // Never include the recovery code in spool metadata.
        operation.setJobTitle(Some(&NSString::from_str("Bosun recovery code")));
        operation.setShowsPrintPanel(true);
        operation.setShowsProgressPanel(true);
        operation.setCanSpawnSeparateThread(false);
        let completed = operation.runOperation();
        // Release AppKit's text storage promptly; Rust buffers are zeroized on drop.
        view.setString(&NSString::from_str(""));
        Ok(completed)
    })
}

#[cfg(any(
    target_os = "macos",
    target_os = "linux",
    target_os = "android",
    target_os = "ios"
))]
fn suggested_name(name: &str) -> &str {
    let basename = name.rsplit(['/', '\\']).next().unwrap_or_default().trim();
    if basename.is_empty()
        || matches!(basename, "." | "..")
        || basename.len() > 255
        || basename.chars().any(char::is_control)
    {
        return "attachment.bin";
    }
    basename
}

#[cfg(any(target_os = "ios", all(test, any(target_os = "macos", target_os = "linux"))))]
const STAGED_EXPORT_PREFIX: &str = "bosun-export-";

#[cfg(any(target_os = "ios", all(test, any(target_os = "macos", target_os = "linux"))))]
fn cleanup_stale_export_dirs(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name();
        if name
            .to_str()
            .is_some_and(|text| text.starts_with(STAGED_EXPORT_PREFIX))
        {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(any(target_os = "ios", all(test, any(target_os = "macos", target_os = "linux"))))]
fn stage_export_file(
    root: &Path,
    name: &str,
    bytes: &[u8],
) -> io::Result<(tempfile::TempDir, std::path::PathBuf)> {
    let safe_name = suggested_name(name);
    let dir = tempfile::Builder::new()
        .prefix(STAGED_EXPORT_PREFIX)
        .tempdir_in(root)?;
    let path = dir.path().join(safe_name);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok((dir, path))
}

#[cfg(target_os = "ios")]
mod ios {
    use super::{cleanup_stale_export_dirs, stage_export_file};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    };

    const STATUS_CANCELLED: i32 = 0;
    const STATUS_COMPLETED: i32 = 1;
    const STATUS_BUSY: i32 = 2;

    static EXPORT_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

    struct ActiveExportGuard;

    impl Drop for ActiveExportGuard {
        fn drop(&mut self) {
            EXPORT_IN_PROGRESS.store(false, Ordering::Release);
        }
    }

    type Reply = unsafe extern "C" fn(usize, i32);

    unsafe extern "C" {
        fn bosun_ios_present_export_sheet(
            path_bytes: *const u8,
            path_len: usize,
            context: usize,
            reply: Reply,
        );
    }

    pub(super) fn present_export_sheet(name: &str, bytes: &[u8]) -> Result<bool, String> {
        if EXPORT_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err("Another export is already in progress".to_owned());
        }
        let _guard = ActiveExportGuard;

        let temp_root = std::env::temp_dir();
        cleanup_stale_export_dirs(&temp_root);

        let (_staged_dir, staged_path) = stage_export_file(&temp_root, name, bytes)
            .map_err(|_| "Could not stage the attachment for export".to_owned())?;
        let path_str = staged_path
            .to_str()
            .ok_or_else(|| "Could not stage the attachment for export".to_owned())?;

        let (sender, receiver) = mpsc::channel::<i32>();
        let context = Box::into_raw(Box::new(sender)) as usize;

        // Objective-C copies path_bytes synchronously and calls reply exactly once
        // (including on error, cancellation, or controller deallocation).
        unsafe {
            bosun_ios_present_export_sheet(path_str.as_ptr(), path_str.len(), context, reply);
        }

        let status = receiver
            .recv()
            .map_err(|_| "Could not share or save the attachment".to_owned())?;

        match status {
            STATUS_COMPLETED => Ok(true),
            STATUS_CANCELLED => Ok(false),
            STATUS_BUSY => Err("Another export is already in progress".to_owned()),
            _ => Err("Could not share or save the attachment".to_owned()),
        }
    }

    unsafe extern "C" fn reply(context: usize, status: i32) {
        let sender = unsafe { Box::from_raw(context as *mut mpsc::Sender<i32>) };
        let _ = sender.send(status);
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn write_attachment(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|_| path.is_absolute() && path.file_name().is_some());
    let parent = parent.ok_or(io::ErrorKind::InvalidInput)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use super::*;

    #[test]
    fn printing_accepts_only_eight_uppercase_alphanumeric_groups() {
        let code = "AB01-CD23-EF45-GH67-IJ89-KLMN-OPQR-STUV";
        assert!(valid_recovery_code(code));
        for invalid in [
            String::new(),
            code.to_lowercase(),
            code.replace('-', " "),
            code.replace('-', ""),
            code.replace('A', "Ä"),
            code.replace('A', "!"),
            format!("{code}\n"),
            format!("{code}-WXYZ"),
            code[..34].to_owned(),
        ] {
            assert!(!valid_recovery_code(&invalid));
        }
    }

    #[test]
    fn only_suggests_a_basename() {
        assert_eq!(suggested_name("../../export.zip"), "export.zip");
        assert_eq!(suggested_name(r"C:\private\export.zip"), "export.zip");
        for name in ["", "..", "some/", "unsafe\nname", &"a".repeat(256)] {
            assert_eq!(suggested_name(name), "attachment.bin");
        }
    }

    #[test]
    fn writes_binary_bytes_and_removes_the_stage_if_publish_fails() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("chosen.bin");
        write_attachment(&path, &[0, 255, 10, 13]).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), [0, 255, 10, 13]);

        let existing_dir = directory.path().join("directory");
        std::fs::create_dir(&existing_dir).unwrap();
        assert!(write_attachment(&existing_dir, &[1]).is_err());
        assert!(existing_dir.is_dir());
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 2);
    }

    #[test]
    fn stages_sanitized_export_file_and_cleans_up_on_drop_and_stale_sweep() {
        let root = tempfile::tempdir().unwrap();
        let unrelated = root.path().join("keep-me");
        std::fs::create_dir(&unrelated).unwrap();
        let stale = root.path().join(format!("{STAGED_EXPORT_PREFIX}stale"));
        std::fs::create_dir(&stale).unwrap();
        std::fs::write(stale.join("old.png"), b"stale").unwrap();

        cleanup_stale_export_dirs(root.path());
        assert!(!stale.exists());
        assert!(unrelated.is_dir());

        let (dir, staged_path) =
            stage_export_file(root.path(), "../../secret/report.pdf", &[0x25, 0x50, 0x44, 0x46])
                .unwrap();
        assert_eq!(staged_path.file_name().unwrap(), "report.pdf");
        assert_eq!(std::fs::read(&staged_path).unwrap(), [0x25, 0x50, 0x44, 0x46]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&staged_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let dir_path = dir.path().to_path_buf();
        drop(dir);
        assert!(!staged_path.exists());
        assert!(!dir_path.exists());
    }
}

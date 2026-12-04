use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use nsh_core::prelude::*;
use zeroize::{Zeroize, Zeroizing};

mod sandbox;

pub const MAX_INPUT: usize = 8 * 1024 * 1024;
const MAX_PAGES: usize = 12;
const MAX_SIDE: f32 = 1024.0;
const MAX_PIXELS: usize = 6 * 1024 * 1024;
const MAX_PNG_BYTES: usize = 8 * 1024 * 1024;
const BAD_PDF: &str = "PDF could not be previewed";
const CANCELLED: &str = "PDF preview cancelled";

#[native_module("bosun/pdf-preview")]
fn native(registry: &mut Registry) {
    registry.module::<PdfPreview>();
}

#[module]
/// Local raster-only preview of verified PDF bytes.
pub struct PdfPreview;

#[derive(JsObject)]
pub struct RasterPage {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

impl Drop for RasterPage {
    fn drop(&mut self) {
        self.png.zeroize();
    }
}

#[derive(JsObject)]
pub struct RasterPreview {
    pub pages: Vec<RasterPage>,
    pub truncated: bool,
}

struct Job {
    id: String,
    cancelled: AtomicBool,
}

static ACTIVE: Mutex<Option<Arc<Job>>> = Mutex::new(None);

struct WorkerSlot(Arc<Job>);

impl Drop for WorkerSlot {
    fn drop(&mut self) {
        *ACTIVE.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }
}

#[module(name = "pdfPreview")]
impl PdfPreview {
    /// Rasterize page content from an in-memory PDF. At most one worker is active.
    pub fn rasterize(bytes: Vec<u8>, id: String) -> Result<Later<RasterPreview>, String> {
        let bytes = Zeroizing::new(bytes);
        if bytes.len() > MAX_INPUT || !bytes.starts_with(b"%PDF-") {
            return Err(BAD_PDF.into());
        }
        let job = Arc::new(Job {
            id,
            cancelled: AtomicBool::new(false),
        });
        {
            let mut active = ACTIVE.lock().map_err(|_| BAD_PDF.to_owned())?;
            if active.is_some() {
                return Err("A PDF preview is already in progress".into());
            }
            *active = Some(job.clone());
        }

        let slot = WorkerSlot(job);
        Ok(Later::new(async move {
            blocking(move || {
                // Malformed files can panic inside a decoder. The slot is released on every exit.
                std::panic::catch_unwind(|| render_pdf(bytes, &slot.0.cancelled))
                    .unwrap_or(Err(BAD_PDF))
            })
            .await
            .map_err(|_| BAD_PDF.to_owned())?
            .map_err(str::to_owned)
        }))
    }

    /// Stop a matching worker before it starts another page.
    pub fn cancel(id: String) {
        if let Ok(active) = ACTIVE.lock()
            && let Some(job) = active.as_ref().filter(|job| job.id == id)
        {
            job.cancelled.store(true, Ordering::Relaxed);
        }
    }
}

pub fn render_pdf(
    bytes: Zeroizing<Vec<u8>>,
    cancelled: &AtomicBool,
) -> Result<RasterPreview, &'static str> {
    if bytes.len() > MAX_INPUT || !bytes.starts_with(b"%PDF-") {
        return Err(BAD_PDF);
    }
    let check_cancelled = || {
        if cancelled.load(Ordering::Relaxed) {
            Err(CANCELLED)
        } else {
            Ok(())
        }
    };
    check_cancelled()?;
    let mut decoder = sandbox::Decoder::open(&bytes, cancelled).map_err(|_| BAD_PDF)?;
    drop(bytes);
    let total = decoder.page_count().map_err(|_| BAD_PDF)?;
    let mut pages = Vec::new();
    let mut pixels_remaining = MAX_PIXELS;
    let mut png_remaining = MAX_PNG_BYTES;
    for index in 0..total.min(MAX_PAGES) {
        check_cancelled()?;
        let page = decoder.load_page(index).map_err(|_| BAD_PDF)?;
        let (width, height) = decoder.dimensions(page).map_err(|_| BAD_PDF)?;
        if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
            return Err(BAD_PDF);
        }
        let scale = (MAX_SIDE / width.max(height)).min(2.0);
        let width = (width * scale) as usize;
        let height = (height * scale) as usize;
        if width == 0 || height == 0 {
            return Err(BAD_PDF);
        }
        let Some(remaining) = pixels_remaining.checked_sub(width * height) else {
            break;
        };
        let page = RasterPage {
            png: decoder
                .rasterize(page, width as u32, height as u32)
                .map_err(|_| BAD_PDF)?,
            width: width as u32,
            height: height as u32,
        };
        check_cancelled()?;
        let Some(bytes) = png_remaining.checked_sub(page.png.len()) else {
            break;
        };
        pixels_remaining = remaining;
        png_remaining = bytes;
        pages.push(page);
    }
    check_cancelled()?;
    if pages.is_empty() {
        return Err(BAD_PDF);
    }
    Ok(RasterPreview {
        truncated: pages.len() < total,
        pages,
    })
}

// Test bridge for Bun's signed loopback fixture. Production calls the same renderer
// through the NSH native module.
use std::{
    io::{self, Read, Write},
    sync::atomic::AtomicBool,
};

use bosun_pdf_preview::{MAX_INPUT, render_pdf};
use zeroize::Zeroizing;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut bytes = Zeroizing::new(Vec::new());
    io::stdin()
        .take((MAX_INPUT + 1) as u64)
        .read_to_end(&mut bytes)?;
    let preview = render_pdf(bytes, &AtomicBool::new(false))?;
    let mut out = io::stdout().lock();
    out.write_all(&[u8::from(preview.truncated), preview.pages.len() as u8])?;
    for page in preview.pages {
        out.write_all(&page.width.to_le_bytes())?;
        out.write_all(&page.height.to_le_bytes())?;
        out.write_all(&(page.png.len() as u32).to_le_bytes())?;
        out.write_all(&page.png)?;
    }
    Ok(())
}

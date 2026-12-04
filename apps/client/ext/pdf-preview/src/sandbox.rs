use std::sync::{
    OnceLock,
    atomic::{AtomicBool, Ordering},
};

use wasmi::{
    Caller, Config, Engine, Error, Instance, Linker, Memory, Module, Nullable, Ref, Store,
    StoreLimits, StoreLimitsBuilder, Val, WasmParams, WasmResults,
};
use zeroize::{Zeroize, Zeroizing};

// The pinned Bun package supplies the wasm and its source/license information. Checkout builds
// resolve it with the rest of the JS dependencies. The app embeds it and opens no runtime file.
const PDFIUM: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../node_modules/@embedpdf/pdfium/dist/pdfium.wasm"
));
const GUEST_MEMORY: usize = 64 * 1024 * 1024;
const GUEST_FUEL: u64 = 160_000_000;
const WASM_PAGE: u64 = 64 * 1024;

static PDF_MODULE: OnceLock<Result<Module, Error>> = OnceLock::new();

fn stopped() -> Error {
    Error::new("PDF preview worker stopped")
}

struct Host<'a> {
    limits: StoreLimits,
    cancelled: &'a AtomicBool,
    callbacks: u8,
}

pub(super) struct Decoder<'a> {
    store: Store<Host<'a>>,
    instance: Instance,
    memory: Memory,
    document: i32,
}

impl<'a> Decoder<'a> {
    pub(super) fn open(bytes: &[u8], cancelled: &'a AtomicBool) -> Result<Self, Error> {
        let mut decoder = Self::instantiate(cancelled)?;
        decoder.call::<_, ()>("__wasm_call_ctors", ())?;
        decoder.call::<_, ()>("FPDF_InitLibrary", ())?;
        let size = i32::try_from(bytes.len()).map_err(|_| stopped())?;
        let ptr: i32 = decoder.call("malloc", size)?;
        if ptr == 0 {
            return Err(stopped());
        }
        decoder
            .memory
            .write(&mut decoder.store, wasm_offset(ptr), bytes)?;
        decoder.document = decoder.call("FPDF_LoadMemDocument", (ptr, size, 0_i32))?;
        if decoder.document == 0 {
            return Err(stopped());
        }
        Ok(decoder)
    }

    fn instantiate(cancelled: &'a AtomicBool) -> Result<Self, Error> {
        let module = PDF_MODULE
            .get_or_init(|| {
                let mut config = Config::default();
                config.consume_fuel(true);
                Module::new(&Engine::new(&config), PDFIUM)
            })
            .as_ref()
            .map_err(|_| stopped())?;
        let mut linker = Linker::new(module.engine());
        for import in module.imports() {
            let kind = HostCall::for_import(import.module(), import.name()).ok_or_else(stopped)?;
            let signature = import.ty().func().ok_or_else(stopped)?.clone();
            linker.func_new(
                import.module(),
                import.name(),
                signature,
                move |caller, args, output| kind.run(caller, args, output),
            )?;
        }
        let limits = StoreLimitsBuilder::new()
            .memory_size(GUEST_MEMORY)
            .memories(1)
            .instances(1)
            .tables(1)
            .table_elements(16_384)
            .trap_on_grow_failure(true)
            .build();
        let mut store = Store::new(
            module.engine(),
            Host {
                limits,
                cancelled,
                callbacks: 0,
            },
        );
        store.limiter(|host| &mut host.limits);
        store.set_fuel(GUEST_FUEL)?;
        let instance = linker.instantiate_and_start(&mut store, module)?;
        let memory = instance.get_memory(&store, "memory").ok_or_else(stopped)?;
        Ok(Self {
            store,
            instance,
            memory,
            document: 0,
        })
    }

    fn call<P: WasmParams, R: WasmResults>(&mut self, name: &str, args: P) -> Result<R, Error> {
        if self.store.data().cancelled.load(Ordering::Relaxed) {
            return Err(stopped());
        }
        self.instance
            .get_typed_func::<P, R>(&self.store, name)?
            .call(&mut self.store, args)
    }

    pub(super) fn page_count(&mut self) -> Result<usize, Error> {
        let count: i32 = self.call("FPDF_GetPageCount", self.document)?;
        usize::try_from(count).map_err(|_| stopped())
    }

    pub(super) fn load_page(&mut self, index: usize) -> Result<i32, Error> {
        let page = self.call("FPDF_LoadPage", (self.document, index as i32))?;
        if page == 0 { Err(stopped()) } else { Ok(page) }
    }

    pub(super) fn dimensions(&mut self, page: i32) -> Result<(f32, f32), Error> {
        Ok((
            self.call("FPDF_GetPageWidthF", page)?,
            self.call("FPDF_GetPageHeightF", page)?,
        ))
    }

    pub(super) fn rasterize(
        &mut self,
        page: i32,
        width: u32,
        height: u32,
    ) -> Result<Vec<u8>, Error> {
        let (w, h) = (width as i32, height as i32);
        let bitmap: i32 = self.call("FPDFBitmap_Create", (w, h, 1_i32))?;
        if bitmap == 0 {
            return Err(stopped());
        }
        let filled: i32 = self.call("FPDFBitmap_FillRect", (bitmap, 0_i32, 0_i32, w, h, -1_i32))?;
        if filled == 0 {
            return Err(stopped());
        }
        // Page content only. No annotation flag, form environment or document-action calls.
        self.call::<_, ()>(
            "FPDF_RenderPageBitmap",
            (bitmap, page, 0_i32, 0_i32, w, h, 0_i32, 0_i32),
        )?;
        let ptr: i32 = self.call("FPDFBitmap_GetBuffer", bitmap)?;
        let stride: i32 = self.call("FPDFBitmap_GetStride", bitmap)?;
        if ptr == 0 || stride != w * 4 {
            return Err(stopped());
        }
        let mut rgba = Zeroizing::new(vec![0; width as usize * height as usize * 4]);
        self.memory.read(&self.store, wasm_offset(ptr), &mut rgba)?;
        self.call::<_, ()>("FPDFBitmap_Destroy", bitmap)?;
        self.call::<_, ()>("FPDF_ClosePage", page)?;
        for pixel in rgba.chunks_exact_mut(4) {
            pixel.swap(0, 2); // PDFium BGRA to the PNG encoder's RGBA.
        }
        let mut png = Zeroizing::new(Vec::new());
        {
            let mut encoder = png::Encoder::new(&mut *png, width, height);
            encoder.set_color(png::ColorType::Rgba);
            let mut writer = encoder.write_header().map_err(|_| stopped())?;
            writer.write_image_data(&rgba).map_err(|_| stopped())?;
        }
        Ok(std::mem::take(&mut *png))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wasmi::TrapCode;

    #[test]
    fn guest_limits_apply_before_a_document_is_loaded() {
        let cancelled = AtomicBool::new(false);
        let mut decoder = Decoder::instantiate(&cancelled).unwrap();
        let original = decoder.memory.data_size(&decoder.store);
        assert!(original < GUEST_MEMORY);
        let additional = (GUEST_MEMORY as u64 / WASM_PAGE) + 1;
        assert!(decoder.memory.grow(&mut decoder.store, additional).is_err());
        assert_eq!(decoder.memory.data_size(&decoder.store), original);
        decoder.store.set_fuel(0).unwrap();
        let error = decoder.call::<_, ()>("__wasm_call_ctors", ()).unwrap_err();
        assert_eq!(error.as_trap_code(), Some(TrapCode::OutOfFuel));
    }
}

impl Drop for Decoder<'_> {
    fn drop(&mut self) {
        self.memory.data_mut(&mut self.store).zeroize();
    }
}

fn wasm_offset(value: i32) -> usize {
    value as u32 as usize
}

#[derive(Clone, Copy)]
enum HostCall {
    Callback,
    Copy,
    Resize,
    EnvironmentSizes,
    Denied(i32),
    Clock,
    EmptyEnvironment,
    Noop,
    Trap,
}

impl HostCall {
    fn for_import(module: &str, name: &str) -> Option<Self> {
        Some(match (module, name) {
            ("env", name) if name.starts_with("invoke_") => Self::Callback,
            ("env", "_emscripten_memcpy_js") => Self::Copy,
            ("env", "emscripten_resize_heap") => Self::Resize,
            ("env", "emscripten_date_now") => Self::Clock,
            ("env", "_tzset_js") => Self::Noop,
            (
                "env",
                "_abort_js"
                | "_emscripten_throw_longjmp"
                | "__assert_fail"
                | "_localtime_js"
                | "_gmtime_js",
            ) => Self::Trap,
            ("wasi_snapshot_preview1", "environ_sizes_get") => Self::EnvironmentSizes,
            ("wasi_snapshot_preview1", "environ_get") => Self::EmptyEnvironment,
            (
                "wasi_snapshot_preview1",
                "fd_close" | "fd_read" | "fd_write" | "fd_sync" | "fd_seek",
            ) => Self::Denied(8),
            (
                "env",
                "__syscall_openat"
                | "__syscall_fcntl64"
                | "__syscall_ioctl"
                | "__syscall_fstat64"
                | "__syscall_stat64"
                | "__syscall_newfstatat"
                | "__syscall_lstat64"
                | "__syscall_getdents64"
                | "__syscall_unlinkat"
                | "__syscall_rmdir"
                | "__syscall_ftruncate64",
            ) => Self::Denied(-8),
            _ => return None,
        })
    }

    fn run(
        self,
        mut caller: Caller<'_, Host<'_>>,
        args: &[Val],
        result: &mut [Val],
    ) -> Result<(), Error> {
        if caller.data().cancelled.load(Ordering::Relaxed) {
            return Err(stopped());
        }
        let memory = || {
            caller
                .get_export("memory")
                .and_then(|value| value.into_memory())
                .ok_or_else(stopped)
        };
        let offset = |index: usize| {
            args.get(index)
                .and_then(Val::i32)
                .map(wasm_offset)
                .ok_or_else(stopped)
        };
        match self {
            Self::Resize => {
                let memory = memory()?;
                let requested = (offset(0)? as u64).div_ceil(WASM_PAGE);
                let additional = requested.saturating_sub(memory.size(&caller));
                result[0] = Val::I32(i32::from(
                    additional == 0 || memory.grow(&mut caller, additional).is_ok(),
                ));
            }
            Self::Copy => {
                let (dst, src, len) = (offset(0)?, offset(1)?, offset(2)?);
                let memory = memory()?;
                let end = src.checked_add(len).ok_or_else(stopped)?;
                let end_dst = dst.checked_add(len).ok_or_else(stopped)?;
                if end.max(end_dst) > memory.data_size(&caller) {
                    return Err(stopped());
                }
                let fuel = caller
                    .get_fuel()?
                    .checked_sub((len as u64).div_ceil(8))
                    .ok_or_else(stopped)?;
                caller.set_fuel(fuel)?;
                memory.data_mut(&mut caller).copy_within(src..end, dst);
            }
            Self::Callback => {
                let depth = caller.data().callbacks;
                if depth >= 16 {
                    return Err(stopped());
                }
                let table = caller
                    .get_export("__indirect_function_table")
                    .and_then(|value| value.into_table())
                    .ok_or_else(stopped)?;
                let Some(Ref::Func(Nullable::Val(callback))) =
                    table.get(&caller, offset(0)? as u64)
                else {
                    return Err(stopped());
                };
                caller.data_mut().callbacks = depth + 1;
                let outcome = callback.call(&mut caller, &args[1..], result);
                caller.data_mut().callbacks = depth;
                return outcome;
            }
            Self::EnvironmentSizes => {
                let memory = memory()?;
                for field in [offset(0)?, offset(1)?] {
                    memory.write(&mut caller, field, &[0; 4])?;
                }
                result[0] = Val::I32(0);
            }
            Self::EmptyEnvironment => result[0] = Val::I32(0),
            Self::Denied(errno) => result[0] = Val::I32(errno),
            Self::Clock => result[0] = Val::F64(0.0.into()),
            Self::Noop => {}
            Self::Trap => return Err(stopped()),
        }
        Ok(())
    }
}

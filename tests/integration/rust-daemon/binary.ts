// The Rust daemon that the integration tests start: a debug build, or the one named in BOSUND_RUST_BIN.
import { existsSync } from "node:fs";
import { join } from "node:path";

export const RUST_BOSUND = process.env.BOSUND_RUST_BIN ?? join(import.meta.dir, "../../../crates/bosund/target/debug/bosund");
/** CI builds it, so a missing one fails there. On a developer's computer the tests are skipped. */
export const hasRustDaemon = !!process.env.CI || existsSync(RUST_BOSUND);

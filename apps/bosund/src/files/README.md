# Project files

This module is an internal daemon API. The caller supplies a canonical path from a locally authorized project registration and passes a path relative to that root. The module has no registration, network, serialization or encryption code.

- `listProjectTree(root, path?)` walks breadth first. It omits denied paths, links, special files and `node_modules` while enumerating. The scan visits at most 2,000 entries and descends at most 16 levels. A directory whose scan was incomplete has its own `truncated` marker, and the top-level result also reports whether any part was truncated.
- `readProjectFile(root, path)` returns a UTF-8 preview up to 1 MiB and detects NUL or malformed UTF-8 within that budget. It drops an incomplete UTF-8 character at a truncation boundary.
- `readProjectBlob(root, path)` yields raw byte chunks of up to 64 KiB and enforces a 32 MiB limit. The consumer must discard the partial result if iteration fails or stops before normal completion.

The filesystem worker resolves paths and scans directories off the daemon's event loop. File data is read asynchronously from held descriptors. An explicit read may follow an in-root symlink, and every actual open walks from a held directory with `O_NOFOLLOW`. Directory entries are classified before any data open, and a held file descriptor is checked again after opening. This is path confinement. An in-root hard link already names the linked inode, so confinement cannot distinguish it from another regular file in the project. Supported targets are Intel and arm64 Darwin and glibc Linux x64/arm64.

The daemon handles `fs.listTree`, `fs.readFile` and `fs.readBlob` under §§5.5.2 and 5.6. It authorizes active clients against the current writer epoch and the project's registered root, stores each sealed response durably, and delivers frames and the terminal result to the requesting mailbox. The terminal result includes the SHA-256 of the concatenated bytes. Partial results are discarded, and sealed frames are retained for 15 minutes.

The path policy applies to the requested path and the resolved path. Tree entries use unsigned UTF-8 sorting and a 4 MiB canonical byte limit.

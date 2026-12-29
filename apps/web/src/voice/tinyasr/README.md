# TinyASR

The speech recognition behind the composer's voice input, unchanged from [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr) at commit `8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0`.

| File here | File there | SHA-256 |
|---|---|---|
| `tinyasr.wasm` | `web/tinyasr.wasm` | `feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7` |
| `tinyasr-relaxed.wasm` | `web/tinyasr-relaxed.wasm` | `02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d` |

The second one uses relaxed SIMD, which is faster and which not every browser has. `worker.ts` picks one.

The models are not in this repository. `models.ts` downloads them from the same commit when voice input is used first, checks their SHA-256 and keeps them on the device: IndexedDB in browsers and on iOS, the app's data directory on macOS. Audio never leaves the device.

To update: replace both files, then change the commit, sizes and hashes in `models.ts` and here. The pages of the desktop app (`web_host.rs`) and of the iOS app (`PageAssets.swift`) may only load from the directory of that repository.

License: GPL-3.0-or-later with an additional permission for app stores. The text ships with the app as `licenses/tinyasr-GPL.txt`. The source is at the commit above.

# Upstream review

Reviewed [waringer/eufy-security-webclient](https://github.com/waringer/eufy-security-webclient) on 2026-12-23.
The [reviewed range](https://github.com/waringer/eufy-security-webclient/compare/9d5eade...d92ee8b) starts after `v0.6.5` and ends at `d92ee8b92a809bd1abdfd937d088e77c4c627758`.
Start the next review after that commit. Backports have different commit IDs in this fork.

## Skipped

| Upstream commit | Reason |
| --- | --- |
| [`7d95134`](https://github.com/waringer/eufy-security-webclient/commit/7d951341829add6062fb80682041cb482a244b06) | Deferred recording playback, SDK 0.6.0, Express 5 and the Docker base image change. The event popup belongs in `public/advanced.html` in this fork. |
| [`42b4140`](https://github.com/waringer/eufy-security-webclient/commit/42b4140826c50dc740a1ecc05c7672720a38884c) | Rate limits the recording endpoint introduced by `7d95134`. Revisit both together. |
| `15f2f53` and merge `8008050` | The notification fix is already in `648b7d3`. |
| `ebe9ee8` and merge `b16770b` | This fork already supports iPhone Safari playback in `02c1982`. |

## Backported

| Upstream | Local | Scope |
| --- | --- | --- |
| `6f5ba16` | `7e761f7` | Updated `ws`, `cross-spawn` and the Express 4-compatible `qs` release. Also patched `body-parser` for Express 4. Omitted unrelated dependency updates. |
| `d92ee8b` | `49ef67b` | Removed `-thread_queue_size` from both FFmpeg inputs to prevent exit 234. |

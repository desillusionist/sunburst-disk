# Electron → Tauri (Rust) migration

Option A from the feasibility review: keep the React renderer, replace the
Electron main process with a Rust core hosted by Tauri v2. The renderer keeps
calling `window.electronAPI.*`; `src/tauri-bridge.js` installs that object on
top of Tauri's `invoke`/`listen`, so `App.jsx` and the components are unchanged.

```
React renderer ──► window.electronAPI (src/tauri-bridge.js)
                        │
                        ▼
        Tauri commands (src-tauri/src/commands.rs)
                        │
                        ▼
     Rust core (scan.rs, capacity.rs, drives.rs) ──► macOS CLI + Swift helpers
```

## Layout

| Path | Purpose |
|---|---|
| `src-tauri/Cargo.toml` | Crate manifest, Tauri v2 + `walkdir`/`libc` |
| `src-tauri/tauri.conf.json` | Window, dev server (`:3000`), bundling |
| `src-tauri/capabilities/default.json` | Core window/event permissions |
| `src-tauri/src/commands.rs` | All `#[tauri::command]` handlers |
| `src-tauri/src/scan.rs` | In-process directory walker + tree builder |
| `src-tauri/src/capacity.rs` | `statfs` + `df`/`diskutil` capacity reads |
| `src-tauri/src/drives.rs` | Mounted-volume discovery |
| `src-tauri/src/types.rs` | Wire types (JSON shapes match the renderer) |
| `src/tauri-bridge.js` | `window.electronAPI` → Tauri `invoke`/`listen` |

The Electron app is untouched and still the default (`npm run electron:dev`).

## Running

```bash
npm install                    # picks up @tauri-apps/cli
npm run tauri:dev              # Vite on :3000 + Rust core
npm run tauri:build            # DMG + .app
```

Rust-only checks (no webview needed):

```bash
npm run rust:test        # fast: cargo test --lib
npm run rust:lint        # fast: clippy --lib --bins, warnings are errors
npm run rust:test:all    # full: also bins + doctests (doctest harness disabled)
npm run rust:lint:all    # full: --all-targets
```

Note: `cargo clippy` builds dependencies in check (metadata-only) mode while
`cargo test` needs codegen, so alternating them rebuilds the dependency graph.
`npm run rust:test` is the recommended single quick pass; run `rust:lint` when
you want lint review. To make switching cheap, install `sccache`
(`cargo install sccache`) and `export RUSTC_WRAPPER=sccache`.

## Command status

| # | IPC channel | Tauri command | Status |
|---|---|---|---|
| 1 | `get-drives` | `get_drives` | ✅ migrated |
| 2 | `get-capacity-snapshot` | `get_capacity_snapshot` | ✅ migrated |
| 3 | `set-window-layout` | `set_window_layout` | ✅ migrated |
| 4 | `scan-directory` | `scan_directory` | ✅ migrated |
| 5 | `cancel-scan` | `cancel_scan` | ✅ migrated |
| 6 | `scan-subdir` | `scan_subdir` | ✅ migrated |
| 7 | `choose-folder` | `choose_folder` | ✅ migrated (`tauri-plugin-dialog`) |
| 8 | `smart-clean-preview` | `smart_clean_preview` | ✅ migrated |
| 9 | `notify-scan-complete` | `notify_scan_complete` | ✅ migrated (`tauri-plugin-notification`) |
| 10 | `scan-archive` | `scan_archive` | ✅ migrated (in-process zip + `bsdtar`) |
| 11 | `watch-current-folder` | `watch_current_folder` | ✅ migrated (`notify`/FSEvents) |
| 12 | `delete-items` | `delete_items` | ✅ migrated (`trash` crate) |
| 13 | `reveal-in-finder` | `reveal_in_finder` | ✅ migrated (`open -R`) |
| 14 | `finder-get-info` | `finder_get_info` | ✅ migrated |
| 15 | `get-open-with-apps` | `get_open_with_apps` | ✅ migrated (objc2 `NSWorkspace`) |
| 16 | `open-with-application` | `open_with_application` | ✅ migrated |
| 17 | `choose-other-application` | `choose_other_application` | ✅ migrated (`tauri-plugin-dialog`) |
| 18 | `eject-drive` | `eject_drive` | ✅ migrated |
| 19 | `show-context-menu` | — | ␀ removed from bridge (renderer never calls it) |
| 20 | `setup-ask-siri` | `setup_ask_siri` | ✅ migrated (`/usr/bin/shortcuts`) |
| 21 | `ask-siri` | `ask_siri` | ✅ migrated |
| 22 | `ask-siri-transform` | `ask_siri_transform` | ✅ migrated |
| 23 | `inspect-item` | `inspect_item` | ✅ migrated |
| 24 | `inspect-items` | `inspect_items` | ✅ migrated |
| 25 | `inspect-app-related` | `inspect_app_related` | ✅ migrated |
| 26 | `terminal-authorize-admin` | `terminal_authorize_admin` | ✅ migrated (`sudo -S -k -v`) |
| 27 | `terminal-revoke-admin` | `terminal_revoke_admin` | ✅ migrated |
| 28 | `hidden-space-authorize` | `hidden_space_authorize` | ✅ migrated |
| 29 | `hidden-space-revoke` | `hidden_space_revoke` | ✅ migrated |
| 30 | `terminal-run-safe` | `terminal_run_safe` | ✅ migrated (allowlist + `sudo -n`) |
| 31 | `quick-look` | `quick_look` | ✅ migrated (bundled Swift helper) |
| 32 | `quick-look-close` | `quick_look_close` | ✅ migrated |
| 33 | `scan-hidden-space` | `scan_hidden_space` | ✅ migrated |
| 34 | `open-full-disk-access-settings` | `open_full_disk_access_settings` | ✅ migrated |
| 35 | `open-system-settings` | `open_system_settings` | ✅ migrated |
| 36 | `save-text-file` | `save_text_file` | ✅ migrated (`tauri-plugin-dialog`) |
| 37 | `get-permission-status` | `get_permission_status` | ✅ migrated |

Events (backend → renderer): `scan-progress` ✅, `scan-complete` ✅,
`folder-watch-change` ✅, `folder-watch-status` ✅ and `quick-look-key` ✅
(emitted by `quick_look` from the helper's stdout and on panel close) are wired in
the bridge. `ask-siri-start`, `ask-siri-result`, `add-to-collector-request` and
`toggle-package-contents-request` remain *subscribed but never emitted*: Electron
only fired them from its **native** context-menu / Ask Siri menu handlers, and the
Tauri renderer performs those same actions from its own in-app menu, so nothing
consumes them.

## Known parity deltas (scanner)

The Rust walker aims to reproduce `du -ak -x` + `buildTreeFromDu`, but a few
behaviours are intentionally different or still to verify:

1. **Junk subtrees are pruned, not just hidden.** Electron dropped `.Trash`,
   `.fseventsd`, etc. *rows* but their bytes were still inside the parent's
   `du` cumulative. Rust excludes them entirely, so a parent's size can be
   slightly smaller. This matches the README's stated intent ("excludes system
   junk") but is not byte-identical to the old numbers.
2. **Block-unit rounding.** Sizes come from `st_blocks * 512`. `du -ak` reports
   rounded 1024-byte units, so individual nodes can differ by <1 KB even when
   totals agree.
3. **Startup-volume `System` split is ported.** The startup scan walks
   `/System` once (the firmlink presents the whole Data volume there) and
   `split_startup_system` promotes `/System/Volumes/Data` to the root and
   appends the sealed OS-volume remainder (`/System` minus `/System/Volumes`)
   as a sibling child. The remainder is **displayed as `System (OS volume)`**
   (path unchanged: `/System`) so it is not ambiguous next to the writable Data
   volume's own `System` directory (`/System/Volumes/Data/System`). Electron
   showed both rows under the name `System`; this label is the only display
   deviation, chosen to resolve the two-`System`-rows confusion. Measured:
   ~42 s, 1.21M items for the full `/System` walk.
4. **Progress percent** is estimated from bytes indexed vs `statfs` used space,
   rather than `du`'s streamed directory rows.
5. **`.DS_Store`** is pruned as a junk *prefix*, same as Electron, which also
   meant it pruned any sibling whose name starts with `.DS_Store`.
6. **Cloud FileProvider domains are pruned.** `~/Library/CloudStorage` (Google
   Drive, etc.) and `~/Library/Mobile Documents` (iCloud Drive) are excluded
   like `SKIP_NAMES`. Electron's `du -ak -x /System` pass walked into them, which
   was fine while they were small but makes a full-disk scan appear to hang once
   a provider holds a large mirror: a single Google Drive domain here enumerates
   hundreds of thousands of *dataless* (0-byte) placeholder stubs through
   `fileproviderd`. These entries are not local disk usage, so leaving the walk
   both is faster and more truthful. A scan whose *root* lies inside such a
   domain is refused with an explicit message rather than walked. Measured
   effect: the startup-volume walk now finishes in ~32 s (was a >150 s timeout).

   **Accuracy caveat (documented decision, not a bug):** pruning these domains
   also excludes any *materialized* cloud files -- the ones the user explicitly
   downloaded / "Keep on this device" -- which do occupy real local bytes. A
   per-entry dataless check (`NSURLIsUbiquitousItemKey`/`isUbiquitousItem`) is not
   viable here because directory enumeration itself is the expensive operation,
   not the per-entry metadata read. The under-reporting is an intentional
   tradeoff; the excluded bytes still appear in the startup `hidden space...`
   reconciliation.
7. **The walk does not cross filesystem boundaries (`du -x` parity).** The device
   id (`st_dev`) of the scan root is recorded and any *directory* on a different
   device is pruned (files on another device are still counted). This is what
   keeps the walker out of other volumes and off network mounts (SMB/NFS under
   `/Volumes/*`), where enumeration is remote and can hang like the cloud
   domains. Pruned domains and pruned mount points are handled the same way and
   are not reported individually; their bytes surface through the startup
   `hidden space...` node.

   **macOS `st_dev` caveat (verified on this machine).** The sealed System volume
   (`/`) and the firmlinked Data volume (`/System/Volumes/Data`) report the *same*
   `st_dev` (16777231) -- they are the synthesized root pair of one APFS
   container -- even though `df` shows them as distinct volumes (`disk3s1s1` vs
   `disk3s5`). So `-x`/this guard does **not** separate System from Data: `du -x
   /` crosses into Data (measured: still running past 70 s, then stuck on the
   cloud mirror), and the startup walk rooted at `/System` likewise includes the
   whole Data tree (measured: 1.21M items, split root `/System/Volumes/Data`).
   The guard separates only *other* devices (e.g. external/`/Volumes` mounts,
   whose devs do differ). No code path roots a scan at `/` regardless: the startup
   drive always maps to `/System`, and custom-folder/subdir scans use an explicit
   path. The ignored `startup_split_probe` doubles as a regression canary -- if
   the guard ever pruned Data, the split would fall back to `/System` and the
   probe's `assert_eq!(root.path, "/System/Volumes/Data")` would fail.
8. **Firmlinks and hardlinks are counted once (`du` parity).** The walk tracks
   `(st_dev, st_ino)` for directories and multiply-linked files (`st_nlink > 1`),
   so a firmlinked directory -- reachable at the same inode under `/System/...`
   and `/System/Volumes/Data/System/...` (e.g. `AssetsV2`, `Assets`, `Caches`,
   `Speech`) -- and hardlinked files are not double-counted. Attribution is made
   deterministic rather than readdir-order dependent: the walk visits
   `/System/Volumes` before its siblings, so the firmlinked inodes are claimed by
   the Data tree and the `System (OS volume)` row stays sealed-volume-only. Only
   directories and multiply-linked files are tracked, so memory stays bounded.
   Verified: `/System/Library` now matches `du -sk` byte-for-byte, and `AssetsV2`
   no longer appears under both trees.

## FSEvents watcher parity

`notify` maps raw FSEvents flags to an `EventKind` and does **not** expose
`kFSEventStreamEventFlagMustScanSubDirs` or the dropped/user-dropped flags that
Electron's Swift helper read. Consequently:

- Recovery (full-scan) is triggered by `EventKind::Any`/`Other` instead of the
  dropped/`mustScanSubDirs` flags. If macOS coalesces silently, notify's
  `Any`/`Other` is the signal we get.
- `rootChanged` is never set from a flag; instead the flush checks whether the
  watched path still exists (`rootMissing`) and detects renames by
  device:inode identity, which is flag-independent and matches Electron.
- Access/metadata events are ignored, preserving the "no blinking on metadata
  churn" behaviour.

The debounce window (450 ms), changed-path mapping between firmlink and Data
volume forms, the 256-path cap and the payload shape are unchanged.

## Archive viewer parity

- Virtual paths use the same `archive://<encodeURIComponent>?entry=...` scheme,
  and entries carry `archiveVirtual`, `archivePath`, `archiveEntry`.
- `.zip` is tried in-process first, then `bsdtar`; other formats go straight to
  `bsdtar -tvf` with a `bsdtar -tf` names-only fallback.
- **Intentional improvement:** Electron computed `itemCount` in map-iteration
  order (parents before children), which under-counts nested directories. The
  Rust builder accumulates counts bottom-up, so a directory's "Objects inside"
  reflects its full descendant count. Sizes and ordering match.
- Unlike Electron, `bsdtar` output is size-capped but not wall-clock timed out
  (std has no portable child timeout); a hung `bsdtar` would block that one
  request thread.

## Smart Clean parity

- Root definitions, entry-matching rules (cache/log/screenshot/installer/
  incomplete/large-download/trash/folder modes), safety limits (120 entries/root,
  300 candidates, 400 duplicate files) and the note strings are unchanged.
- Duplicate detection uses a SHA-256 sample (first + last 64 KB) like Electron,
  but hashes **sequentially** rather than with 3-way concurrency; entry
  measurement is likewise sequential. Results are identical, just less parallel.
- Duplicate candidates carry `categoryId: "duplicates"` (Electron left it
  `undefined`), so the renderer's category filter can actually select them.
- `modifiedAt` is an ISO-8601 UTC string produced by a built-in civil-date
  conversion (no date crate).

## Quick Look

The native `electron/quicklook-preview` Swift helper is bundled via
`bundle.resources` and located at runtime through a candidate search
(`_up_/electron/…`, `electron/…`, the resource root, and the in-tree dev path).
The helper is spawned per preview; JSON key lines from its stdout are forwarded
as `quick-look-key` events, and the child is SIGTERM'd on close/replace.
Run `npm run build:quicklook` before `tauri build`/`tauri dev` so the binary
exists, otherwise `quick_look` returns “Native Quick Look helper is not built.”

## Ask Siri

`setup-ask-siri` / `ask-siri` / `ask-siri-transform` use `/usr/bin/shortcuts`
(list + background `run` with a real `--output-path`), and emit
`ask-siri-start` / `ask-siri-result`.

**Delta:** Electron's `setupAskSiriShortcut` checked the *return value* of
`shell.openExternal`, which resolves `void`, so its success branch was
unreachable. The Rust version returns `{ ok:true, opened:true, setupRequired:true }`
when `/usr/bin/open` exits 0, which is the intended behaviour the renderer
expects.

- **r13** — Fixes and hardening:
  - **Scanner rewritten path-free.** The walker no longer stores a `PathBuf`
    plus a `HashMap<PathBuf, usize>` per entry; parents come from a depth
    stack and paths are built only for materialised nodes. Memory per full-disk
    scan drops from potentially gigabytes to a compact record. Measured on
    `/System/Library` (425k entries): **9.2 s vs `du`'s 12.1 s**.
  - **Eject detection fixed.** `is_ejectable_mount_info` matched single spaces,
    but `diskutil info` aligns with multiple spaces; it now uses the Electron
    `\s+` regexes. External drives show `Eject “…”` again.
  - **`/Volumes/Recovery` hidden** from the Home list (system-managed recoveryOS
    volume; a deliberate deviation from Electron, which listed it).
  - **`show-context-menu`** stub removed from the bridge: nothing calls it.
  - **Scan progress note:** the percent bar caps near the visible/used ratio
    (often ~35%) because most of the system disk is hidden space that the walk
    cannot index; it jumps to “Finalizing”/100% when the walk completes. This
    matches Electron.

## Next steps

The IPC command surface is complete (see the Command status table above).
Everything that remains is optional:

1. **Quick Look helper.** Still the bundled Swift `quicklook-preview` resource.
   An `objc2` `QLPreviewPanel` port is possible but not required. (The
   `fsevents-watcher` and `openwith-applications` helpers are already superseded
   by `notify` and `objc2` and are no longer bundled.)
2. **Native `show-context-menu`** -- Electron-parity only. The renderer draws its
   own menu and never calls it, so this is not needed for the app to work.
3. **Bundle identifier.** `com.sunburstdisk.app` ends with `.app`; Tauri warns
   that this can conflict with the macOS application-bundle extension. Changing
   it resets the app's TCC grants (Full Disk Access, notifications), so it is
   deferred.

## Revision history

- **r2** — Added `choose_folder` (dialog plugin) and `delete_items` (`trash`
  crate with the Electron path/protected-system guards). Commands: 8 migrated.
- **r3** — Added `inspect_item` / `inspect_items` (file classification, `mdls`
  media probe, permissions/access/birthtime), parallelised across threads.
  Commands: 10 migrated. `inspect_app_related` still pending.
- **r4** — Added `reveal_in_finder` (`open -R`, no new dependency) and
  `inspect_app_related` (`~/Library` resource discovery for `.app` bundles).
  Commands: 12 migrated.
- **r5** — Added `get_open_with_apps` (objc2 `NSWorkspace`, replacing the Swift
  helper), `open_with_application`, `choose_other_application`,
  `finder_get_info`. Commands: 16 migrated. `show-context-menu` left pending
  because the renderer draws its own menu and never calls it.
- **r6** — Added `watch_current_folder` using the `notify` crate (FSEvents on
  macOS), replacing the Swift `fsevents-watcher` helper. Commands: 17 migrated.
  See the watcher parity note below.
- **r7** — Added `scan_archive`: in-process ZIP central-directory parser
  (UTF-8 flag + Info-ZIP Unicode Path extra field) with a `bsdtar -tvf` →
  `bsdtar -tf` fallback for other formats. Commands: 18 migrated.
- **r8** — Added `notify_scan_complete` (`tauri-plugin-notification`): system
  notification + `scan-complete` renderer event. Commands: 19 migrated.
  Dock-bounce/beep are not ported (the notification sound covers the alert).
- **r9** — Utility batch: `get_permission_status`, `open_system_settings`,
  `save_text_file` (dialog plugin), `eject_drive` (`diskutil eject` with the
  external/ejectable guard). Commands: 23 migrated.
- **r11** — Added `scan_hidden_space` (diagnostic candidates + purgeable +
  remainder rows) and `smart_clean_preview` (roots, entry rules, duplicate
  detection via sampled SHA-256). Commands: 31 migrated. See the Smart Clean
  parity note below.
- **r12** — Added the Ask Siri bridge (`setup_ask_siri`, `ask_siri`,
  `ask_siri_transform`) and Quick Look (`quick_look`, `quick_look_close`) with
  the Swift helper bundled as a resource. Commands: 37 migrated; only the
  unused `show-context-menu` remains pending.
- **r14** — Fixed the system-disk scan hang. Root cause: cloud FileProvider
  domains (`~/Library/CloudStorage`, `~/Library/Mobile Documents`) mirror huge
  numbers of dataless placeholder files, so walking them dominated the scan and
  left it sitting at ~35% (the cosmetic `statfs` cap) indefinitely. The walker
  now prunes those domains like `SKIP_NAMES`, and refuses an explicit scan
  rooted inside one instead of appearing to hang. Startup-volume scan:
  **~32 s, 767k items** (was >150 s / not finishing). Two `scan` unit tests
  added; see parity delta 6.
- **r15** — Ported the startup-volume `/System` split (parity delta 3). The
  startup scan now walks `/System` once and `split_startup_system` promotes the
  Data volume to the root while appending the sealed OS-volume remainder as a
  distinct child, so the chart shows both System folders again instead of
  folding the OS volume into `hidden space...`. The remainder is labelled
  `System (OS volume)` (path stays `/System`) to disambiguate it from the Data
  volume's `System`. Full `/System` walk: **~42 s, 1.21M items**; Data `System`
  <redacted-size> and OS volume <redacted-size>, within rounding of the Electron numbers.
  Unit tests: `startup_split_promotes_data_and_keeps_os_remainder`,
  `startup_split_without_volumes_is_a_noop`, plus `startup_split_probe` (ignored).
- **r16** — UI + scan hardening:
  - **Window drag fixed.** The `data-tauri-drag-region` attribute alone was not
    enough: the Tauri window plugin's `start_dragging` invoke was denied because
    `capabilities/default.json` lacked `core:window:allow-start-dragging` (and
    `…allow-internal-toggle-maximize` for double-click). Added both, and widened
    the drag surface by marking only the interactive breadcrumb pills
    `data-tauri-drag-region="false"` (the rest of the top header band drags).
  - **Drive dropdown** now shows `View saved scan` / `Scan again` only after a
    prior scan; the menu itself is omitted when it would be empty.
  - **Device-boundary guard** extracted to `crosses_device_boundary` (`du -x`
    parity) and unit-tested; see parity delta 7.
- **r17** — Verification + docs (no behaviour change). Confirmed on this machine
  that `/`, `/System` and `/System/Volumes/Data` share one `st_dev` (APFS
  synthesized root pair), so the device guard neither prunes Data from the
  `/System` startup walk nor would from a `/`-rooted one (`du -x /` crosses into
  Data too). Audited that no code path roots a scan at `/`. Corrected the stale
  docs: `quick-look-key` *is* emitted (the other four legacy event names are
  replaced by the renderer's own menu), rewrote the "Next steps" list, and
  documented the `st_dev` finding in code and parity delta 7.
- **r18** — Cleanup + release:
  - **Belt-and-braces guard.** `ScanOptions.protected_roots` marks directories
    that must never be pruned by the `st_dev` guard; the startup walk protects
    `/System/Volumes/Data`, so the Data volume is walked even on a hypothetical
    macOS build that reports it on a distinct device. New
    `should_prune_dir` predicate + unit tests.
  - **Removed dead Electron-era files:** `electron/main.js`, `electron/preload.cjs`,
    the `fsevents-watcher` and `openwith-applications` helpers (binary + Swift
    source), and `installer/`. Kept `electron/quicklook-preview{,.swift}` because
    the binary is still a bundled Tauri resource.
  - **`package.json` pruned:** dropped the `main` field, the Electron
    scripts/`pkg` block, and the `electron`, `electron-builder`, `concurrently`,
    `wait-on`, `next` dependencies (328 packages removed from the install).
  - **README** rewritten for the Tauri/Rust architecture (`tauri:dev`,
    `tauri:build`, `rust:*`), new structure tree.
  - **Release built:** `Sunburst Disk.app` (7.48 MiB) and
    `Sunburst Disk_0.3.0_aarch64.dmg` (7.42 MiB).
- **r19** — Icon + drag-drop:
  - **macOS 26 icon.** Vendored the Icon Composer bundle
    (`src-tauri/icons/Sunburst Disk.icon`) and added `scripts/build-icon.sh` /
    `npm run build:icon` to compile it with `actool` into `Assets.car` (carrying
    the `NSAppearanceNameAqua` / `NSAppearanceNameDarkAqua` / `ISAppearanceTintable`
    appearances) plus a fallback `icon.icns`. `tauri.conf.json` copies
    `Assets.car` into `Contents/Resources` via `bundle.macOS.files`, and
    `src-tauri/Info.plist` supplies `CFBundleIconName`, so macOS 26+ uses the
    asset-catalog icon (light/dark/tinted) while older macOS falls back to
    `icon.icns`. Verified with `xcrun assetutil --info`. App size 7.48 → 8.59 MiB.
  - **Collector drag-and-drop fixed.** Tauri replaces the webview drag-drop
    handler (`dragDropEnabled` defaults to `true`), which swallowed the HTML5
    drag events, so chart/tree drags never reached the Collector. Set
    `app.windows[0].dragDropEnabled = false`. The `[+]` buttons were unaffected
    because they don't use DnD.
- **r20** — Firmlink / hardlink double-count fix (Option B: keep the two-System
  model). Added a `(st_dev, st_ino)` `Visited` set (directories + `nlink > 1`
  files only) to the walk, plus a `sort_by` that visits `/System/Volumes` before
  its siblings so firmlinked inodes are claimed by the Data tree deliberately
  rather than by readdir order. `split_startup_system` and the
  `System (OS volume)` label are unchanged. New tests:
  `visited_dedupes_directories_and_multiply_linked_files`,
  `hardlinked_files_are_counted_once` (fast) and `firmlink_counted_once`,
  `firmlink_attribution` (ignored probes over a real `/System` walk). See parity
  delta 8.
- **r21** — Purgeable-space fix. `diskutil info` no longer prints a `Purgeable
  Space` line on current macOS (observed on macOS 27.2 / APFS), so the Hidden
  Space row unconditionally read `0 B`. Purgeable is now derived from Foundation
  volume resource values --
  `volumeAvailableCapacityForImportantUsage - volumeAvailableCapacity`, the
  Finder/DaisyDisk definition -- via `objc2-foundation` (features `NSValue` +
  `NSError`), with the `diskutil` regex kept as a fallback. Measured <redacted-size> /.
  Also fixed the Hidden Space remainder to subtract the purgeable row, so the
  children no longer sum to more than the parent `hidden space...` node.
- **r22** — Hidden-space snapshots + Smart Clean coverage:
  - **Snapshots row.** Hidden Space now lists local APFS snapshots
    (`tmutil listlocalsnapshots /`). Public tooling cannot size them, so the row
    shows the count and is flagged unmeasured; their space is otherwise accounted
    inside Purgeable. The remainder row is renamed `Other protected space` →
    `Still hidden` for DaisyDisk parity.
  - **Smart Clean expansion.** New roots for local language-model weights
    (`~/.cache/huggingface`, `~/.ollama/models`, `~/.lmstudio/models`,
    `~/.cache/whisper`, GPT4All), Apple device backups
    (`~/Library/Application Support/MobileSync/Backup`), Xcode simulator systems
    (`CoreSimulator/Devices`, `CoreSimulator/Images`, `iOS DeviceSupport`,
    `Archives`) and other caches/logs/language resources (`~/.npm/_cacache`,
    `Application Support/CrashReporter`, `Library/Speech`). Sensitivity is now
    evaluated *relative to the root*, so an explicitly defined root that itself
    lives under `Application Support` (device backups) yields candidates while
    sensitive areas nested inside it stay excluded. New tests:
    `sensitive_is_checked_relative_to_the_root`,
    `new_smart_clean_roots_are_registered`, plus `hidden_space_probe` /
    `preview_probe` (ignored).
- **r23** — Renderer polish (content-tree header + locked hidden-space slice):
  - The locked `hidden space...` slice is a neutral 1px outline with no fill --
    the pale-red fill is reserved for the unlocked session. On hover the base
    outline is suppressed (via the new `lockedHiddenHoverPath` prop) and the pulse
    overlay strokes it with alpha `0.9 · (1 − pulse)`, so it fades from its normal
    look down to fully transparent. Previously the locked slice was pale-red and
    the hover pulse went 25%→100% opacity *on top of* the static outline, so it
    never reached transparent.
  - The `preview` and `top 100` badges are removed from the content-tree title
    area to free up space.
  - The content-tree title (`legend-title`) now crawls automatically whenever a
    slice is hovered, so a long hovered name is readable without hovering the
    title text itself.
  - The `Sort & Filter` text button is replaced by the compact `ListFilter`
    Lucide icon (equivalent to the SF Symbol `line.3.horizontal.decrease`),
    keeping its `title`, `aria-label`, active- and filters-active states.
- **r24** — Smart Clean rows show candidate age. Each row renders the age from
  the candidate's ISO `modifiedAt` (e.g. `35d ago`, or `today`), and safe,
  regenerable candidates older than 60 days get an
  "Unused for N days — consider cleaning" hint. Visible candidates are now
  ordered largest-first. No backend change was needed: the Rust
  `SmartCleanCandidate` already serialized `modifiedAt`, `category` and
  `categoryId`.
- **r25** — Removed developer-machine data from the shipped app:
  - The startup drive name was hardcoded to the developer's disk (`iDāsOS`), so
    every install showed that name. `drives.rs` now reads the user's real disk
    name from `diskutil info /` (`Volume Name`), falling back to
    `Macintosh HD`; the Data volume (often just `Data`) is not used as a source.
  - `fallback_drives()` no longer invents the developer's volumes (`exAPFS`,
    `I-MOVIES`); it returns one startup drive with no metrics.
  - The renderer's `DEFAULT_DRIVES` (the same developer disks) is gone — drives
    start empty and come only from the backend.
  - `APP_VERSION` was a stale `0.2.6` literal; it is now injected by Vite from
    `package.json` (`__APP_VERSION__`), so the onboarding copy tracks the real
    release.
- **r26** — “Check for Updates…” + onboarding changelog:
  - A light update check in the drives footer compares the running `APP_VERSION`
    with the newest GitHub release (`releases/latest`) and offers a Download link,
    opened through the new `open_external_url` command (http/https only). It never
    downloads or installs anything.
  - The onboarding “Recent improvements” list is now driven by
    `RELEASE_HIGHLIGHTS` (one entry per version) instead of a hardcoded bullet, so
    each release updates its own copy; the first-run modal still shows
    `CORE_FEATURES`.
  - The repository is now **public**, so `releases/latest` is reachable anonymously
    and the check reports the newest version directly; if GitHub is unreachable it
    falls back to “Couldn’t check · Open releases”.
- **r27** — “Check for Updates…” moved into the app menu:
  - It now sits in the macOS app menu directly below “About Sunburst Disk”.
    `lib.rs` builds Tauri’s default menu (which preserves About/Edit/Window/Help
    and their shortcuts) and inserts the item at position 1.
  - The check itself moved to Rust (`commands::check_for_update`): it fetches
    `releases/latest` with the system `curl` (so the core gains no HTTP client
    dependency), compares versions numerically, and reports the outcome in a
    native dialog with a Download / Open Releases Page action. The webview no
    longer performs the request, so the drives-footer button, its state, its CSS
    and the `openExternalUrl` bridge method were removed.
  - New test: `update_versions_compare_numerically`.
- **r28** — In-app update download (no browser, and no notarization needed):
  - “Check for Updates…” no longer opens the releases page. It downloads the
    release DMG itself (system `curl`, into `~/Downloads`), streaming progress via
    the `update-download` event that the renderer shows as a bottom-right toast
    (`.update-toast`).
  - When the download finishes the DMG is mounted (`hdiutil attach -nobrowse`) and
    its Finder window is opened, so the user drags the app onto the Applications
    alias that the DMG already provides. A native dialog explains the last step.
  - Because the download is performed by the app, and its Info.plist has no
    `LSFileQuarantineEnabled`, neither the DMG nor the app inside carries a
    `com.apple.quarantine` attribute — verified — so the copied app launches
    without a Gatekeeper prompt. That is why no notarization and no
    `.command`/README quarantine helper are needed; Tauri’s DMG config can only
    set window layout, not add files to the volume.
  - Trade-off versus `tauri-plugin-updater`: the DMG is not signature-verified
    (trust rests on TLS to github.com plus repository access), and nothing is
    installed automatically — the user always performs the drag.
- **r29** — Drive fullness percentage fix. The drives screen computed the startup
  disk's percentage as `used / total`, but on APFS a volume's `total` is the
  *volume's* size while `available` is the whole container's shared free space, so
  a 245 GB disk with 148 MB free read as **75%** instead of ~100% (measured here:
  75.11% instead of `df`'s 88.53%). Both `drives.rs` (new `capacity_percent`) and
  the renderer's `syncDriveCapacityFromSnapshot` now use `used / (used + available)`
  and round up, matching `df`'s Capacity column. New test:
  `capacity_percent_uses_shared_free_space`.
- **r30** — Fixed the in-app update's mount step. It invoked `/usr/sbin/hdiutil`,
  which does not exist — `hdiutil` lives in `/usr/bin` (`diskutil` is the one in
  `/usr/sbin`) — so every download failed at mount time with “No such file or
  directory (os error 2)” even though the DMG had arrived. The path is corrected
  and the new test `update_binaries_exist` asserts the absolute paths the update
  flow shells out to.
- **r31** — Smart Clean hang fixed. Two unbounded operations could stall the
  preview indefinitely:
  - **Hashing dataless files.** The duplicate pass sampled the SHA-256 of up to 400
    files. With iCloud “Desktop & Documents” enabled, `~/Documents/*` are dataless
    placeholders, so reading them made macOS *download* them: the preview hung for
    more than 13 minutes and pulled the user's data over the network. Files with
    no allocated blocks (`st_blocks == 0`) are now skipped (`has_local_contents`),
    which takes the full preview from minutes to **~0.8 s** here.
  - **`du -sk -x` per directory candidate.** It has no timeout and no pruning, so a
    cloud FileProvider domain under any candidate could be crawled and dataless
    files materialised. It is replaced by `measure_dir_bytes`: a bounded in-process
    walk (20k entries, depth 8) that prunes cloud domains exactly like the main
    scanner, never follows symlinks and stays on one filesystem, like `-x`.
  New tests: `dataless_files_have_no_local_contents`,
  `measure_dir_bytes_skips_cloud_domains`; new probe `root_timing_probe` times each
  stage. Note `related.rs` still measures app-related directories with `du -sk -x`
  (stat only, no content reads) — the same pattern, left as-is for now.
- **r32** — Cloud Storage panel (read-only). The home page's *System Smart Clean*
  button was redundant — the drive page's Smart Clean menu offers the identical
  "Current Storage" scope — so it is replaced by **Cloud Storage**, backed by
  `cloud.rs`:
  - **Cloud providers**: every FileProvider domain under `~/Library/CloudStorage`
    plus iCloud Drive, each showing the size the content *would* take in the cloud
    (logical bytes, dataless placeholders included), what it actually costs locally
    (`st_blocks`), how many files are not downloaded, and the largest locally stored
    items. Two commands (`cloud_storage_survey`, `cloud_storage_client_state`) so
    the fast half renders while the slow provider walk is still running.
  - **Cloud client state**: the local indexes/caches the clients keep (measured
    here: Google Drive <redacted-size>, Dropbox <redacted-size>). Reported, never offered for
    deletion — it is client state, not a regenerable cache.
  - Walks are `lstat`-only (no file is ever read, so placeholders are never
    materialised), bounded by 30k entries / depth 24 / a 5 s deadline per root, and
    flagged `truncated` when the deadline binds — streaming providers enumerate
    lazily, so a partial figure is shown as "≥". Symlinks are skipped and each walk
    stays on one filesystem.
  - iCloud "Desktop & Documents" sync is detected by comparing the *followed* inode
    of `~/Documents` with `com~apple~CloudDocs/Documents` (a symlink) and warned
    about, since those bytes appear in both the cloud total and the home scan.
    No cloud APIs, no quota lookups, no deletion.
  New tests: `known_providers_get_friendly_names`,
  `walk_separates_cloud_and_local_bytes`; new probe `cloud_survey_probe`.
- **r33** — Cloud tree + sunburst (v2a, read-only). The Cloud Storage panel gains a
  per-provider **Scan** action that opens the provider as a read-only sunburst and
  content tree, measured in the same **logical** bytes as the panel ($st_size$:
  a dataless placeholder reports its full size while occupying no blocks).
  - The local scanner's depth-first walk cannot serve this: a FileProvider mirror
    enumerates at roughly 100 entries/second here (a Google Drive `find` needed
    **6m25s for 60k entries and had not finished**), so an unbounded walk would
    look exactly like the hang r31 fixed. Cloud mode therefore takes a separate
    **bounded breadth-first** path in `scan.rs` (`scan_cloud_tree`, dispatched from
    `scan_tree` when `ScanOptions::cloud`), capped at 4 000 entries / depth 8 /
    12 s per root. Breadth-first matters: depth-first would spend the whole budget
    inside the first subfolder and show one deep branch instead of the provider's
    actual shape. Measured here: iCloud Drive completes in **0.1 s** (<redacted-size>,
    complete); Google Drive stops at the deadline in **~12.6 s** (<redacted-size>, flagged
    partial).
  - Every cloud node carries `cloudManaged`, and the new `truncated` flag marks a
    snapshot that stopped at its budget. `getRiskInfo` refuses `cloudManaged`
    nodes, which disables the legend “+”, the context menu action, the sidebar
    button and Smart Clean export in one place; the Smart Clean toolbar menu and
    the drive-capacity legend rows are hidden in cloud view, which also shows an
    indeterminate progress bar with a running entry count and a read-only banner.
    The walk still never reads a file, so browsing never downloads content.
    Lazy drill-down (`scan_subdir`) and folder refresh forward the same cloud flag.
  - Renderer: `cloudView` state + `cloudModeRef`; `handleScanDrive(drive, { cloud })`
    skips the (local-disk) capacity snapshot in cloud mode and never persists a
    cloud pseudo-drive to the drives list. iCloud Desktop/Documents double-counting
    is avoided by not descending the `com~apple~CloudDocs` symlinks at all
    (`scan_cloud_tree` skips every symlink, matching the local scanner).
  New tests: `cloud_scan_is_read_only_breadth_first_and_size_ordered`,
  `cloud_scan_stops_at_the_entry_budget_and_flags_truncation`; new probe
  `cloud_tree_probe`.
- **r34** — Cloud size accounting fixed. A real Google Drive folder (`My Drive/::
  a folder ::`) showed a **<redacted-size>** total while a visible child showed **<redacted-size>**, and
  several siblings all showed an identical **<sentinel-size>**. Diagnosis: the walk counted
  each **directory's own `st_size`**, and on a cloud FileProvider that is neither
  meaningful nor stable -- while macOS is still hydrating a folder it reports a
  `<sentinel-bytes>`-byte (~2 MiB) sentinel, then settles to a few hundred bytes (the same
  nine directories read `<sentinel-bytes>` during enumeration and `96`–`608` afterwards).
  So un-descended directories were priced at that sentinel, the parent total summed
  only shallow entries, and a later `scan_subdir` enrichment raised a child
  to <redacted-size> without touching its stale ancestors.
  - **Directories size from children only.** `scan_cloud_tree` now contributes
    `0` for a directory and its `st_size` only for a file, so a directory's size is
    exactly the sum of its children and a parent can never be smaller than a child.
    Measured on the real folder: root went `<redacted-bytes>` ->
    `<redacted-bytes>` (-<redacted-size> of directory-inode/sentinel bytes), and `a large child`
    `<redacted-bytes>` -> `<redacted-bytes>` (a small difference).
  - **Truncation is first-class and propagates upward.** Any directory the walk did
    not fully enumerate -- cut by the entry budget, the deadline, or the depth cap
    -- is flagged `truncated`, and so is every ancestor. A test/override seam
    (`ScanOptions::cloud_entry_budget` / `cloud_max_depth`) makes the cut
    deterministic in tests.
  - **Renderer honours the lower bound.** New `src/lib/cloudTree.js`
    (`recomputeAncestorSizes`, `nodeSizeLabel`): after a lazy drill-down the
    ancestor sizes are recomputed from their children (so an enriched child can
    never exceed its parent, and the header total equals the sum of the displayed
    children), and a partial node is shown as `≥ <size>`, or `partial` when nothing
    has been loaded yet, instead of a misleading precise number.
  New tests: `cloud_directories_size_from_children_only`,
  `cloud_truncation_propagates_and_unwalked_directories_are_zero`;
  `src/lib/cloudTree.test.js`.
- **r35** — Opening a cloud folder now fills in its sizes. r34 made truncation
  honest, but it exposed the real UX problem: the **top-level provider scan is
  bounded**, so the subtree it materialises for a folder (e.g. `a shared cloud folder
  ` — only `a large child` walked before the budget ran out) is mostly `partial`, and
  opening that folder did **not** re-walk it. `navigateTo` only triggered a scan
  when `children.length === 0`, so a folder that already had (starved) children was
  shown as-is and the user had to open each child by hand to get a number.
  - **A partial folder is re-walked when opened.** `navigateTo` treats a cloud node
    flagged `truncated` as needing a scan even when it has children.
  - **The opened folder is walked in full.** New `ScanOptions::cloud_unbounded`
    (set by `scan_subdir` for cloud) drops the entry budget *and* the deadline, so
    the walk is the cloud equivalent of Finder's Get Info: every child gets a real
    size. The top-level provider scan stays bounded -- walking all of Google Drive
    unbounded would look exactly like the hang this feature exists to avoid.
  - **Cancellable and visible.** `scan_subdir` now registers in `ScanJobs`
    (`register`/`release`, which do not supersede one another like `begin` does, so
    concurrent lazy drill-downs cannot cancel each other), emits `scan-progress`,
    and returns `ScanResult::Cancelled`; the node-loading UI shows an indeterminate
    bar, a live item count and a Cancel button. A monotonic token drops the result
    of a superseded walk so it cannot hijack the view.
  New test: `cloud_folder_scan_can_be_unbounded`; new renderer test
  “re-walks a partially-scanned cloud folder in full when it is opened”.
- **r36** — Cloud folder-open is **capped**, with an opt-in exact walk. r35 made
  opening a folder walk it in full, uncapped. That reintroduced the 0.3.7 hang class
  at the *navigation* layer: opening `My Drive` walked the whole Drive, and
  "cancellable" is not enough when the trigger is a routine action the user must
  then police. The policy is now three explicit modes (`scan::CloudScanMode`):
  - `Provider` (default, `scan_directory`): 4 000 entries / 12 s, so the chart
    appears at once; the provider-level chart stays partial-with-`>=`.
  - `Folder` (`scan_subdir`, i.e. opening a folder): a generous **60 000 entries /
    45 s** cap. Most folders finish and show real sizes with no `>=`
    (`a shared cloud folder` -> <redacted-size> across its children); one that binds the cap
    stops and falls back to a `>=` lower bound. Never uncapped by default.
  - `Exact` (opt-in): no cap at all, still cancellable, only when the user presses
    **Calculate exact size** -- shown per-folder next to the size whenever the opened
    folder is `truncated`.
  The directory-own-size invariant is now asserted **in code** (`debug_assert_eq!`
  in `build()`: a directory's size is the sum of its children) as well as in tests,
  so the earlier `<sentinel-bytes>`-byte "<sentinel-size>" placeholder can never reappear as a
  directory's size -- an un-walked directory is `0` + `truncated`, never its own
  `lstat`/`st_size`.
  New/renamed tests: `cloud_folder_scan_is_capped_by_default_and_exact_on_demand`,
  `cloud_directory_size_is_never_its_own_lstat_size`; new renderer test
  “falls back to a lower bound when the folder cap binds, and offers Calculate exact size”.
- **r37** — Cloud depth cap fixed. r36's three modes all still applied
  `CLOUD_MAX_DEPTH = 8`, including `Exact`. Real content is deeper than that: on
  this Mac `a deeply nested cloud folder`
  bottoms out at exactly 8 levels, so the depth-8 frontier directories were marked
  `truncated`, which propagated to the root — the parent read `>= <redacted-size>` and the
  child `>= <redacted-size>` even after an exact walk, while drilling *into* the child
  re-rooted the walk (depth resets) and showed exact numbers. A 12-level fixture in
  `Exact` mode returned size 0, which is the deterministic proof. The limits are now
  `CLOUD_MAX_DEPTH = 64` (bounded walks) and `CLOUD_EXACT_MAX_DEPTH = 1024` (exact),
  kept only to bound `build()` recursion; entry/time caps are unchanged, so the
  runaway protection is unaffected. Measured after: the folder is an exact
  <redacted-bytes> B (all children) and the project an exact <redacted-bytes> B (14
  children), both `truncated: None` in `Folder` and `Exact` mode.
  New test: `cloud_exact_scan_is_not_capped_by_depth`.
- **r38** — Cloud "on this Mac" accounting + an offline filter (v2a, read-only). A
  cloud tree now carries, per node, the bytes the item actually occupies on this Mac
  beside its cloud (logical) size, so the two are never conflated:
  - **Carried from the same `lstat`.** `scan_cloud_tree` already stats each entry to
    read `st_size`; it now also records `st_blocks * 512` as `localBytes` (zero for a
    directory). The local figure therefore costs no extra I/O and never reads,
    downloads or pins a placeholder -- the no-download guarantee is unchanged.
  - **Rolls up exactly like the cloud size.** The reverse pass accumulates
    `local_bytes` bottom-up with the same sum-of-children rule, and `build()` asserts
    it (`debug_assert_eq!`) just as it does for `size`: a directory's local bytes are
    the sum of its children's, never its own inode blocks. The renderer mirrors this
    in `recomputeAncestorSizes`, which now recomputes `localBytes` on every ancestor
    of an enriched child. A partial folder's figure is a lower bound (`>=`), matching
    its cloud size.
  - **Shown, not hidden.** The content tree's pinned summary footer carries an
    "on this Mac" total beside the cloud-size total (the footer is fixed at the
    bottom so the totals stay on screen while the list scrolls), and every
    content-tree / legend row that has local bytes carries a small badge with just
    that item's local figure. `TreeNode.localBytes` is an optional field
    (`skip_serializing_if` none), so local-disk scans are unaffected. The
    read-only cloud notice is now dismissible (an `x`), and the per-folder
    **Calculate exact size** action moved to the sunburst pane's top-right corner.
  - **Availability filters.** Two toggles in the Sort & Filter pane's **Type**
    section -- `isAvailableOffline` (`localBytes > 0`) and `isAvailableOnline`
    (`localBytes == 0`, its exact complement) -- restrict the tree to what is
    genuinely stored locally or to cloud-only placeholders. Selecting exactly one
    constrains the list; selecting both (or neither) adds no constraint. They are
    pure display predicates over the already-measured tree and never touch the
    filesystem -- the only sense in which this feature relates to "offline";
    nothing is materialised or pinned.
  New tests: `cloud_local_bytes_come_from_blocks_and_roll_up` (a sparse placeholder
  proves the figure tracks blocks, not `st_size`, and every directory's local bytes
  equal the sum of its children); renderer tests for the local-byte rollup and the
  availability filters (unit + an end-to-end flow test).
- **r39** — Cloud "Move to Google Drive Trash" (the one cloud write path, v2b). The
  Phase 0/A spikes showed evict is unavailable to a third-party app
  (`NSFileProviderManager.evictItem` is denied, `-2001`) while trash is not, so the
  app gained exactly one cloud write operation:
  - **One explicit allowance, one place.** `getRiskInfo` keeps refusing local
    deletion for every cloud node (`canDelete: false`) and adds a single,
    separately-tested `canTrashCloud: true`, consumed only by the new cloud basket
    (`canCloudBasket`). The local Collector, Smart Clean export and the local
    `delete_items` path are untouched and still refuse cloud nodes.
  - **Separate container.** A cloud-only basket (`src/App.jsx`) mirrors the
    Collector but never mixes local and cloud items; items are staged via the row
    `+`, the context menu or drag, shown with per-item size and a running count and
    total.
  - **Typed confirmation.** Nothing runs until the user types the exact item count;
    the copy states the cloud-wide effect, ~30-day recovery via Google Drive Trash,
    and that it does not free local disk space.
  - **Sequential, cancellable, per-item.** `cloud_trash::trash_items` runs one
    `FileManager.trashItem` at a time via the `trash` crate's `NsFileManager`
    method (not its Finder/osascript default), emitting `cloud-trash-progress` and
    honouring the cancel flag registered by `trash_cloud_items` (cancelled with
    `cancel_scan`). Failed items stay staged. The tree is refreshed so trashed
    items leave the view; cloud size drops and `localBytes` is deliberately left
    unchanged (trashing does not reclaim local disk).
  - **Guardrails.** `trash_cloud_items` refuses any path not inside a File Provider
    cloud domain (`/Library/CloudStorage/` or `/Library/Mobile Documents/`) and any
    protected system path, dedupes nested staging, and never reads, downloads,
    pins or materialises content. Phase A proved with a 1 ms `st_blocks` sampler
    that trashing a **dataless placeholder** does not download it.
  New tests: `cloud_path_detection_is_narrow`, `refuses_non_cloud_and_protected_paths`,
  `nested_duplicates_are_dropped`, `non_cloud_items_fail_before_the_filesystem_is_touched`,
  `cancellation_stops_before_the_first_item`; renderer boundary tests in
  `src/lib/risk.test.js` (local deletion refused, cloud basket allowed) and the
  cloud-flow basket + typed-confirmation flow.
- **r40** — Provider-aware cloud-trash labels and recovery wording, an
  account-aware Trash URL, and a staging undo (0.4.1).
  - **Everything derives from the provider.** `cloudProviderLabel` derives the
    provider name from the provider folder (`GoogleDrive-<email>`, `OneDrive-…`,
    `Mobile Documents`), and `cloudRecoveryCopy` derives the recovery destination
    and wording. Every cloud-trash string -- basket button, confirm title, body and
    button, success message, recovery note, empty state, legend and context menu --
    reads from those two helpers, so none can fall back to a hard-coded provider.
  - **Recovery destination is provider-correct.** Google Drive → "Google Drive
    Trash" (the "Open … Trash" action is shown for Google Drive only); iCloud Drive
    → "Recently Deleted", recoverable in the Files app or at iCloud.com, with no
    button. Verified on this Mac that an iCloud `trashItem` lands in
    `~/Library/Mobile Documents/.Trash` (iCloud's Recently Deleted), not `~/.Trash`.
  - **Account-aware Trash URL.** `googleDriveTrashUrl` opens
    `https://drive.google.com/drive/trash?authuser=<email>` for the viewed account
    (the email form, not a positional `/u/N` index), so it follows whichever Drive
    is scanned and survives account add/remove. Google preserves the `authuser`
    parameter through its sign-in redirect (verified with `curl`).
  - **⌘Z staging undo.** A snapshot stack (`cloudBasketUndoRef`) records the basket
    before each add/remove/clear and ⌘Z pops it in cloud view. It only edits the
    staged list -- it can never trash or restore -- and the stack is dropped when a
    trash run completes, so ⌘Z can never resurrect trashed items.
  - **Cloud Storage panel note.** It now states that the panel lists system cloud
    mirrors (File Provider) only, and that a sync folder in a custom location (for
    example Dropbox on an external drive) is scanned as a regular folder.
- **r41 (spike only — not shipped)** — Un-trash feasibility. Moving an item from
  the provider trash (the `resultingItemURL` that `trashItem` returns) back to its
  original path restores the **same provider object** on **both Google Drive and
  iCloud Drive**: `isTrashed` flips `1 -> 0`, the item identifier is unchanged, the
  move is instant (~0 ms) and downloads nothing, and the state is stable after 20 s.
  Google's trash is `<provider>/.Trash`; iCloud's is
  `~/Library/Mobile Documents/.Trash`. Cloud-side propagation to other devices was
  not directly observed (no web UI / second device in the spike). Deliberately not
  built: if pursued it must be an explicit, time-boxed "Undo last Move to Trash"
  tied to the last batch (never a global ⌘Z), capturing `originalPath ->
  trashedURL` per item and reporting partial-restore failures.
- **r42** — Cloud “available offline” sizing and a home-screen loading state
  (0.4.2).
  - **Offline sizing.** With `cloudOffline` active, the display tree
    (`buildDisplayNode` / `buildShallowDisplayNode`) sizes each cloud node by
    `localBytes`, so the sunburst slices, centre hub, legend rows and header all
    describe bytes on this Mac. Restricted to `cloudManaged` nodes, and the
    availability flags are cleared when leaving the cloud view, so a stale flag
    cannot filter or re-size a local scan.
  - **Drive enumeration spinner.** The home screen shows a themed, announced
    spinner while the native drive list is being enumerated.
- **r43** — Terminal predictive typing and a wider admin-write scope (0.4.3).
  - **Predictive typing.** `src/lib/terminalComplete.js` is a pure completion
    engine over the loaded scan tree, a per-directory listing cache and static
    command/flag data: path completion (including an empty argument token, so a
    destination/target folder can be browsed), program completion, per-command
    flag completion and history prediction. The drawer shows an inline ghost
    (mirror overlay) plus a keyboard-driven dropdown of up to 50 entries
    (directories first, then name); ↑/↓ navigate and scroll the active item into
    view, Tab/→ accept the *highlighted* item, and Esc dismisses the list
    *without* closing the drawer. Tab/→ never execute a command, and ⌘Z undoes
    the last edit or predictive insertion (a local undo stack, not the app
    shortcut).
  - **Command options in the list.** An empty argument token also lists that
    command's options (`ls -a -A -l …`, `du`, `df`), so flags are discoverable
    without typing a dash first; flags already used on the line are omitted, and
    commands without known options list paths only.
  - **Outside-the-tree paths.** A read-only `list_directory` command (readdir +
    entry types only -- never reads contents, never materialises a placeholder)
    backs completion for paths the scan tree does not contain, debounced and
    cached per directory.
  - **Live reconciliation through firmlinks.** macOS delivers firmlink events in
    the presentation form (`/Applications/x`) even when the change was made via
    the Data volume, while a scan may hold either form — and `notify` drops every
    event that is not under a watched path. The watcher now attaches its stream to
    every existing presentation of the open folder (`/Applications` *and*
    `/System/Volumes/Data/Applications`). Previously an admin `mv` inside such a
    folder left the content tree stale while the badge still read “Live”.
  - **Wider admin scope.** `touch`, `mkdir -p`, `rm`, `mv`, `cp -R` and `ln -s`
    may target paths outside the current folder, but every target must stay on a
    mounted drive and outside the protected system roots (including the top-level
    firmlink aliases). The `--` separator is now optional (a target starting with
    `-` is still rejected); symlinks in the existing prefix are resolved before
    the check; and a refusal names the reason (protected path / off-drive) rather
    than only the generic allowlist message.
  - **Password prompt.** Submitting an admin-shaped command while locked opens the
    macOS password prompt (the command is kept and runs after unlock). If sudo's
    cached credential expires, `terminal_run_safe` returns `needsAdmin`, drops the
    in-app authorization, and the renderer re-prompts instead of surfacing the raw
    `sudo: a password is required` error. The password is never stored. A command
    that succeeds without printing anything reports `✓ done` rather than an empty
    result, so `mv`/`cp`/`touch` cannot be mistaken for a no-op.
  - **Reusable sudo credential.** `sudo -S -k -v` only *validates* a password:
    since sudo 1.9.10, `-k` combined with an option that may require a password
    makes sudo ignore cached credentials and skip updating them, so the later
    `sudo -n` calls found no ticket and every admin command looped on
    “a password is required”. Unlocking now drops any cached ticket (`sudo -k`),
    authenticates with a plain `sudo -S -v` (which does update the cache) and
    proves the ticket with `sudo -n -v` before reporting success.
- **r51** — Live drive list (mounts and ejects while running).
  - `volumes.rs` watches `/Volumes` with `notify` (FSEvents, non-recursive) and
    emits `volumes-changed` with the sorted list of mount points. A mount point
    is recognised by its `st_dev` differing from `/Volumes`'s — a leftover empty
    mount-point directory on the root filesystem is not a mount. A 2 s poll in
    the same worker is a safety net for network shares that produce no directory
    event; the event is emitted only when the list actually changed, so the poll
    is silent in the steady state. FSEvents bursts are coalesced with a 450 ms
    debounce before the list is re-read.
  - `lib.rs` manages `volumes::VolumeWatch` and starts it in `.setup`.
  - The renderer (`App.jsx`) refreshes the drive list on three triggers: the
    `volumes-changed` event, window `focus`, and entering the home view
    (`viewState === 'drives'`). All three call through `drivesRefreshRef` so the
    listener effect registered earlier does not capture a stale `fetchDrives`.
  - `fetchDrives` now clears `currentDrive` when a non-custom, non-cloud drive
    in the list no longer exists; custom folders and the synthetic cloud drive
    are never in `df` and are left alone.
- **r50** — Two more themes: Amber CRT and LCD Green.
  - The single `matrixTheme` boolean became a theme id in a `THEMES` registry
    (`classic`, `matrix`, `amber`, `lcd`). The window class is `theme-<id>`, the
    id is persisted under `sunburst-disk.theme` (an unknown saved value falls
    back to Classic), and every non-Classic theme is a **monochrome phosphor**
    skin: `getNodeColor()` and the chart take one `accent` instead of the
    per-item palette.
  - `SunburstChart` now takes an `accent` prop and treats any non-Classic theme
    as mono (`mono = theme !== 'classic'`) for the accent fill, the hairline
    slice gaps, the hidden-space outline and the hub tint. Matrix renders exactly
    as before because its accent is still `#39ff66`.
  - The two skins live in one token-driven CSS block: `.theme-amber` and
    `.theme-lcd` define `--skin-*` (surface, line, accent, ink, hover, glow) plus
    the scrollbar variables, and the shared `:is(.theme-amber, .theme-lcd) …`
    rules consume them. This keeps the bespoke Matrix rule set (243 blocks)
    untouched instead of duplicating or rewriting it.
  - Both skins are dark on purpose, so surfaces the skin does not name still
    inherit the readable Classic slate rather than going light-on-light. Their
    signature is an overlay on the window that never takes input: scanlines plus
    a vignette for Amber CRT, a fine pixel grid for LCD Green.
  - The Theme menu is generated from the registry (swatch, label, check) and the
    Dock progress colour follows the active theme's accent.
- **r49** — Sort & Filter polish, type-ahead, themed scrollbars.
  - **“Date added”.** The sort option is now `sortBy: 'added'` and orders by
    `createdAt` from the shared `inspectItems` metadata read (Finder's own “Date
    Added” comes from Spotlight; APFS creation time is the closest `lstat` value).
    `needsDisplayMetadata` and the batch-inspect effect follow the new key, so the
    timestamps are fetched only when a date sort (or the Modified filter) is on.
    The Modified *filter* still means modification time.
  - **Active-sort signal.** `filtersActive` now also covers deviation of
    `sortBy`/`sortDirection`, not just the filters, so the funnel goes yellow for
    any non-default view. A test pins the class on a direction change and its
    removal after Reset.
  - **Type list without a scrollbar.** `.view-type-multiselect` had
    `max-height: 142px; overflow-y: auto`, which clipped half the types in cloud
    views (12 types + 2 availability rows). It now grows, and the panel itself
    scrolls only when the window is too short (`max-height: calc(100% - 12px)`);
    the file list below absorbs the height change (its own `overflow-y: auto`
    implies the automatic minimum size is 0, so it can shrink).
  - **Themed scrollbars, globally.** The root declares `color-scheme: dark` —
    without it the WKWebView paints the *system* overlay scrollbar light inside a
    dark pane, which is the mismatch seen on macOS versions that still draw it
    themselves. One `*::-webkit-scrollbar` rule (9px, translucent thumb,
    padding-box border) plus `--scrollbar-thumb`/`--scrollbar-thumb-hover`
    variables (green under `.theme-matrix`) replaces the ad-hoc 4px/7px rules per
    component, so every pane — including dialogs and the terminal — matches.
  - **Type-ahead.** A window `keydown` listener (active only in the scan view and
    not while loading) buffers printable keys for 700 ms and jumps to the first
    visible child whose name starts with the buffer, then highlights it and
    scrolls its row into view. Repeating a letter with no longer prefix match
    cycles through that letter's names. Inputs, textareas, selects,
    contenteditable and anything inside an `aria-modal` dialog are ignored, and
    Escape clears the buffer.
- **r48** — Honest scan progress for folder scans.
  - `ScanProgress.percent` for a scan rooted at a folder used to divide the
    bytes walked by the *volume's* `statfs` used bytes, so a folder on a large
    disk sat at ~1% for the whole walk. `scan_tree` now resolves the denominator
    with `progress_total(root, expected_bytes, subtree)`:
    - a size the caller already knows wins (`expected_bytes`), which is the
      common case — a re-scan, a refresh or a drill-down all know the folder's
      size from the tree;
    - a folder with no known size is **indeterminate** (`percent: -1`), because
      dividing by the volume is what made the bar look stuck;
    - only a whole-volume walk still falls back to `statfs` used bytes.
  - `scan_directory` (volume) and `scan_subdir` (always a subtree) both accept
    `expectedBytes`; `ScanOptions` gained `expected_bytes` and `subtree`, both
    serde-defaulted so older callers keep the volume behaviour. The renderer
    treats `percent < 0` as indeterminate: the in-app bar runs the existing
    indeterminate sweep with a live item count, and the Dock gets a small
    activity sliver rather than a bar parked at zero.
  - The Dock throttle skips only *small* rapid movement (under 6% within 200 ms).
    A visible jump — notably the first real percentage after an indeterminate
    start — must land immediately, or the first honest update would be dropped.
- **r47** — Scan progress on the Dock icon.
  - `dock_progress::set()` installs a slim bar into the app's
    `NSDockTile.contentView` — macOS has no public API for Dock-tile progress;
    this is what Safari does for downloads. Two things were not obvious:
    - **The tile may have no content view at all.** A running app can have
      `dockTile.contentView == nil` (AppKit draws the icon directly), which is the
      case here — so the first update installs a container that draws the app
      icon itself, and every later update finds it.
    - **The tile only re-snapshots its view hierarchy**, so changing the value of
      an attached indicator never repaints it: every update detaches the previous
      bar and attaches a fresh one whose value is already set, then calls
      `display()`.
    Verified by photographing the Dock from a packaged build (20% / 95% / cleared,
    and the themed bar growing during a real scan).
  - The renderer mirrors `scanProgress.percent` while the scan is `loading`,
    throttled to one update per 200 ms and skipped under a 2% change, and sends
    `null` as soon as the scan stops, so the bar clears on completion, cancel or
    error. “Preparing” (`percent < 0`) leaves the previous state alone. A theme
    switch bypasses the throttle so the colour updates immediately.
  - The bar follows the theme: without a colour the system `NSProgressIndicator`
    is used (system accent colour, native look); with a colour — the Matrix theme
    passes its `#39ff66` accent — a small `NSView` subclass
    (`SunburstDockBarView`) draws a rounded track and fill. Both share the
    detach/re-attach step, so switching the theme mid-scan repaints in the new
    colour. Verified by photographing the Dock in both themes.
  - `set_dock_progress` hops to the main thread with `run_on_main_thread`; off the
    main thread the call is a no-op, which is unit-tested.
- **r46** — Roomier file list, draggable panes, stable signing, permission hint.
  - **Name column.** `.legend-label` was capped at `flex: 0 1 160px`, so a wide
    window left a large empty gap before the size column. It is now
    `flex: 1 1 auto` with no `max-width`, so a name takes the space the size
    column does not need and truncates only when the pane is genuinely narrow.
  - **Draggable panes.** Two `role="separator"` dividers between the chart, the
    file list and the inspector: pointer drag plus ←/→ (2% of the chart+list
    region per step, 16px for the inspector), clamped to 25–78% and 220–620px.
    The inspector sits in a `.details-pane` wrapper so its width changes without
    touching the child component.
  - **Stable code identity.** The bundle is now ad-hoc signed
    (`bundle.macOS.signingIdentity: "-"`), so `codesign` reports
    `Identifier=com.sunburstdisk.app` with the Info.plist bound and the
    designated requirement satisfied. Previously the app was only
    linker-signed and reported a hash-derived identifier (`sunburst_disk-…`)
    that changes with every build, which left macOS TCC without a stable
    “allow Downloads” record.
  - **Full Disk Access hint.** When `get_permission_status` reports
    `not-granted`, the scan screen offers a dismissible hint explaining that
    macOS asks for Downloads/Desktop/Documents until Full Disk Access is granted,
    with a button that opens that pane (`open_system_settings` now accepts
    `full-disk-access` and `files-and-folders`).
- **r45** — One universal build (Apple Silicon + Intel).
  - Releases now ship a single universal app: `tauri build --target
    universal-apple-darwin` lipo-merges the arm64 and x86_64 Rust binaries, so the
    same DMG runs natively on both kinds of Mac. The arm64 runner cross-compiles
    the Intel slice, so no Intel hardware is needed to build.
  - The Quick Look helper is compiled for both slices and lipo'd by
    `scripts/build-quicklook.sh` (`npm run build:quicklook`). It is spawned as a
    child process, so an arm64-only helper silently breaks Quick Look on Intel;
    the committed universal binary and the script both prevent that.
  - CI asserts that the app binary *and* the bundled helper under
    `Contents/Resources/_up_/electron/` carry both architectures, so a missing
    slice fails the release instead of shipping.
  - Cost: bundle ~14 MiB, DMG ~8.4 MiB (was ~9 MiB / ~6 MiB arm64-only).
- **r44** — Terminal refinements and “Move & Symlink” (0.4.3).
  - **Arrows are cursor navigation.** Only Tab inserts the highlighted prediction;
    →/← never insert, so moving the caret through a line can no longer replace it.
  - **Scrollback, not a single result.** Results accumulate in a scrollable pane
    (bounded to 200k characters) and are pinned to the newest line; only an
    explicit `clear` empties it. The header also has a “fill the panel” toggle that
    expands the drawer over the whole content area.
  - **Quoted paths.** A prediction for a name containing a space is inserted
    already quoted (`"My Documents/"`), and the admin refusal explains that a
    path with spaces must be quoted — unquoted, a shell reads it as several
    arguments, exactly as `mv` would.
  - **Read-only commands never use sudo.** `terminal_run_safe` derived
    `use_admin` from the unlocked session alone, so `ls` ran under `sudo -n` and,
    once the ticket expired, failed with “a password is required”, dropped the
    admin session and opened the password prompt. `should_use_admin()` now also
    requires the command to be a write.
  - **History persists.** Command lines are stored in `localStorage`
    (`sunburst-disk.terminal-history`, bounded to the last 100) and restored on
    launch. Output and passwords are never stored.
  - **A write refreshes the open folder.** After a successful admin write the
    open folder is rescanned and the on-demand completion cache is dropped, so the
    content tree, the sunburst and the prediction list reflect the change at once;
    the FSEvents watcher remains the background path.
  - **Move & Symlink.** From the chart's and the content tree's context menu:
    choose a destination in the native folder panel, confirm, and the item moves
    there with a symlink left at its old path (`move_and_symlink`). Undo
    (`undo_move_and_symlink`) acts only while that symlink still points at the
    moved item, and is offered as a short-lived toast tied to the last move. Both
    directions use `/bin/mv -n` (so a collision never clobbers), stay on mounted
    drives outside the protected roots, and use an unlocked administrator session
    when the move would otherwise be refused for permissions. Nothing reads file
    contents or materialises a cloud placeholder.

## Terminal security model

The allowlists are compiled with the `regex` crate. The read-only set is
unchanged; admin writes now also accept the plain (no `--`) forms:

- Read-only: `pwd`, `df -h`, `ls`, `ls -la`, `ls -lah`, `du -sh` (optionally
  with a single unquoted argument containing no shell metacharacters).
- Admin writes require a validated password (which leaves a reusable sudo
  credential behind) then run under `sudo -n /bin/zsh -lc`:
  `touch`, `mkdir -p`, `rm [-i] [--]`, `mv [--]`, `cp -R [--]`, `ln -s [--]`.
  Targets may leave the current folder (the working directory only anchors
  relative paths) but must stay on a mounted drive and outside the protected
  system roots.
- Protected targets are refused: `/System`, `/System/Volumes/Data/{System,usr,
  private,…}` and the top-level firmlink aliases (`/usr`, `/private`, `/etc`,
  `/var`, `/tmp`, `/bin`, `/sbin`, `/Library`, …). The path is lexically resolved
  (`..` collapsed, `~` expanded) and also checked after resolving symlinks in its
  existing prefix, so a symlink cannot point at a protected location.
- `sudo`, arbitrary shell and unlisted flags remain blocked. Covered by unit
  tests in `src/terminal.rs`.

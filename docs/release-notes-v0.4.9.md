# Sunburst Disk 0.4.9

The **Rust + Tauri v2** macOS disk analyzer with an interactive sunburst.

> The Home screen now notices drives mounted and ejected in Finder while the
> app is running.

## Changes since 0.4.8

- **Live drive list.** The Home screen is a snapshot of `df`, and it used to be
  read once at launch — a volume mounted or ejected in Finder afterwards stayed
  invisible until the app was relaunched. A small watcher on `/Volumes` now
  reports mount and eject changes (FSEvents with a two-second poll as a safety
  net for network shares), and the list is re-read when the app is told about a
  change, when the window regains focus, and when you come back to Home from a
  scan. A change is only reported when the mount list actually differs, so an
  idle app stays quiet.

- **Ejected drives don't linger.** A drive that disappears is removed from the
  list straight away and is no longer kept as the selected drive.

- Custom folders and the cloud drive are unaffected: the refresh merges native
  rows with your saved folders exactly as before.

## Downloads

| File | Size | Notes |
|---|---|---|
| `Sunburst.Disk_0.4.9_universal.dmg` | ~8.5 MB | macOS 11+, Apple Silicon **and** Intel |
| `Sunburst.Disk_universal.app.tar.gz` | ~8.5 MB | the same app bundle, archived |

**One universal build.** Both slices are inside the single DMG; macOS picks the
native one automatically.

## Notes

- **Local scans remain review-only.** Nothing is deleted automatically; cloud
  items still move to the provider's Trash only on explicit, typed confirmation.
- Everything else from 0.4.8 is unchanged — the four themes (Classic, Matrix,
  Amber CRT, LCD Green), the working Dock bar, honest folder progress, Date
  added sorting, the yellow Sort & Filter signal, type-ahead and themed
  scrollbars.
- Licensed under the [MIT License](LICENSE).

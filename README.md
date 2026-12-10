# <img src="app-icon.png" width="38" alt="SnapGit app icon"> SnapGit

> 🚀 A lightweight, fast and stable Git desktop client, built with **Tauri 2 + Vue 3 + Rust**. Native on Windows, macOS and Linux, with light / dark themes and a bilingual (中文 / English) interface.

**[简体中文](README.zh-CN.md)** · **[⬇ Download installers](https://github.com/gusijin/SnapGit/releases/latest)**

[![Free](https://img.shields.io/badge/price-100%25%20FREE-brightgreen)](LICENSE)
[![No activation](https://img.shields.io/badge/activation-NOT%20REQUIRED-brightgreen)](#download)
[![Version](https://img.shields.io/badge/version-1.0.12-2d6cdf)](https://github.com/gusijin/SnapGit/releases/tag/v1.0.12)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-2d6cdf)](https://github.com/gusijin/SnapGit/releases/latest)
[![Stack](https://img.shields.io/badge/Tauri%202%20%2B%20Vue%203%20%2B%20Rust-24c8db)](https://github.com/gusijin/SnapGit)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**💯 100% free & open source — no activation, ever.** No account, no license key, no sign-in, no trial period, no paid tier. Download the installer, open a repository, and SnapGit is ready to use immediately.

![SnapGit working tree view, light theme](docs/screenshots/en/worktree-light.png)

<sub>Working tree: repository / branch / stash / tag panels, changed files, a detail panel with **Diff · Blame · File History**, the commit log and the bottom status bar. Screenshots use sample repository data.</sub>

## Download

Installers for **1.0.12** are available from **[GitHub Releases](https://github.com/gusijin/SnapGit/releases/latest)**. Windows, macOS and Linux packages are built automatically when a `v*` tag is pushed (see [CI](#ci)).

> ✅ All installers are free to download. There is no registration, activation step or trial period — just install it and open a repository.

| Platform | Architecture | Installer |
| --- | --- | --- |
| Windows | x64 (64-bit) | [GitHub Releases](https://github.com/gusijin/SnapGit/releases/latest) |
| Windows | x86 (32-bit) | [GitHub Releases](https://github.com/gusijin/SnapGit/releases/latest) |
| macOS | Apple Silicon (arm64) | [GitHub Releases](https://github.com/gusijin/SnapGit/releases/latest) |
| macOS | Intel (x86_64) | [GitHub Releases](https://github.com/gusijin/SnapGit/releases/latest) |
| Linux | x86_64 | `.deb` and AppImage from [GitHub Releases](https://github.com/gusijin/SnapGit/releases/latest) |

### Windows

1. Download `SnapGit_1.0.12_x64-setup.exe` — pick the `x86` build **only** on 32-bit Windows.
2. Run the NSIS installer. The WebView2 Runtime is installed automatically when missing.
3. Launch SnapGit and use **File → Open Repository**; the first-run scan also finds local repositories for you.

### Mac

1. Download the `.dmg` that matches your chip: `aarch64` for Apple Silicon, `x64` for Intel.
2. Open the DMG and drag **SnapGit** into `Applications`.
3. **After installing**, open Terminal and run this once (the DMG also includes `安装说明.txt` with the same steps):

   ```bash
   sudo xattr -d com.apple.quarantine /Applications/SnapGit.app
   ```

   Builds are **ad-hoc signed but not notarized** with an Apple Developer ID, so Gatekeeper may report that the app is damaged; you can also right-click the app and choose **Open**. The command only removes the download quarantine attribute and does not modify the app. Distributing to other Macs requires a Developer ID signature and notarization — see [Dev Build](#dev-build).

> Prefer to build it yourself? Jump to [Dev Build](#dev-build).

## User Interface

| # | Area | What it does |
| --- | --- | --- |
| ① | **Menu bar & toolbar** | File / Edit / Repository / Branch / View / Help, plus one-click Pull, Commit, Push, refresh, branch switch and the `↑N ↓N` ahead/behind indicator. On macOS the menu lives in the system menu bar. |
| ② | **Left sidebar** | Repository list (collapsible), local / remote branches with ahead-behind badges, stashes, and optional **Tags** / **Submodules** panels from the View menu. Panel splitters are draggable and their positions are remembered. |
| ③ | **Working tree** | Changed files on top; the middle detail panel switches between **Diff**, **Blame** and **File History** — with word-level changes, syntax highlighting, a minimap ruler, curved hunk connectors and hunk-level staging — and the commit log below can be collapsed from View. |
| ④ | **History view** | Full commit graph with branch / tag chips, the selected commit's file list and the same switchable detail panel. Right-click a commit for tag / cherry-pick / revert / reset actions. |
| ⑤ | **Status bar** | Always visible at the bottom, across views: `repository · working tree summary`, live pull progress (`Receiving objects · 34% · 1.2 MiB · 300 KiB/s`), or a red unresolved-conflict warning. |

**History view** — click a commit to inspect its files and diff:

![SnapGit history view with commit graph](docs/screenshots/en/history-view.png)

**Code archaeology** — open Blame or follow-rename file history from the changed-file context menu, or switch tabs in the detail panel:

![SnapGit per-line Blame view](docs/screenshots/en/code-archaeology.png)

**Branch comparison** — right-click a branch and choose **Compare with current branch** to see unique commits, changed files and a merge-base diff:

![SnapGit branch comparison](docs/screenshots/en/branch-compare.png)

**Dark theme** — switch from **View → Toggle Theme** (or the toolbar icon); preference is saved:

![SnapGit working tree view, dark theme](docs/screenshots/en/worktree-dark.png)

The **Tags and Submodules panels are hidden by default**. Enable them from **View → Tags / Submodules**; the choice is persisted and restored on the next launch.

## Features

- **Free & activation-free** — open source under Apache-2.0; no account, no license key, no trial, no paid tier. Every feature works right after installation.
- **Repositories** — open, clone, initialize and scan local repos; recent-repository list, cached first-run scan and right-click **Open in File Manager** for a fast start.
- **Branches** — create, checkout, rename, merge, delete local / remote branches; ahead / behind counts; compare any two branches with unique commits and changed files; detached-HEAD awareness.
- **Tags** — create lightweight or annotated tags, checkout (detached HEAD), and push, fetch or delete local and remote tags; also create a tag from any commit in the log.
- **Code archaeology** — per-line Blame, follow-rename file history with historical diff previews, and merge-base branch comparison.
- **Commits & sync** — stage files, commit, commit-and-push, pull with merge / rebase strategy, non-fast-forward recovery with **Pull and Push**, automatic silent fetch of all remotes (`--tags --prune`) on open and every 5 minutes, push failure classification (credentials / SSH / non-ff), automatic fallback across all detected SSH private keys.
- **Fine-grained commits** — stage or unstage individual hunks, amend the last commit, reset soft / mixed / hard, and cherry-pick or revert commits from the log with conflict continue / abort support.
- **Diff viewer** — two-pane line-level diff with syntax highlighting, word-level changes, EOL mismatch hints, binary-file protection and a 100000-line cap for huge files; an editable diff window for quick fixes.
- **Conflict resolution** — a three-pane merge editor (ours / working / theirs) with curved connectors, plus explicit finish-merge / continue-rebase / abort actions (also for cherry-pick / revert conflicts). Committing is blocked until conflicts are resolved.
- **Submodules** — list, open, add, update (including from remote), sync and remove, with initialization / pointer-change / dirty status.
- **Stashes** — create, apply, pop, rename and drop.
- **Workspace convenience** — right-click a changed file to discard a deletion or open Blame / file history, toggle the commit log panel from View, and switch between Diff / Blame / File History in one detail panel.
- **Experience** — light / dark theme, 中文 / English UI, bottom status bar, live pull progress, draggable panels, conflict guards and staged loading that keeps the first screen responsive on large repositories.
- **Cross-platform** — Windows x64 / x86, macOS Apple Silicon / Intel and Linux x86_64 from a single codebase (WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux).

## Dev Build

### Requirements

- Node.js 20+, Rust 1.70+, Git
- Windows: Visual Studio Build Tools (MSVC + WebView2)
- macOS: Xcode Command Line Tools
- Linux: WebKitGTK 4.1 and AppIndicator runtime libraries

```bash
npm install
npm run tauri dev      # start the app in development mode
npm run build          # type-check + build the frontend only
```

The application version has one source of truth in `package.json`. The build and Tauri scripts synchronize the Tauri and Rust package metadata automatically.

### Packaging

```bash
# Windows (NSIS installer, x64 by default)
npm run tauri -- build --bundles nsis

# Windows 32-bit (add the target once)
rustup target add i686-pc-windows-msvc
npm run tauri -- build --target i686-pc-windows-msvc --bundles nsis

# macOS (must run on a Mac; Apple disallows cross-compiling macOS bundles)
npm run tauri -- build --bundles dmg
```

Output lands in `src-tauri/target/release/bundle/` (or `src-tauri/target/<triple>/release/bundle/` when `--target` is used). macOS builds are ad-hoc signed by default; use a Developer ID in `bundle.macOS.signingIdentity` and notarize before distributing.

### CI

`.github/workflows/release.yml` builds six release artifacts with Windows x64 + x86, macOS arm64 + x86_64, and Linux x86_64 jobs. Pull requests and pushes to `main` also run the quality checks in `.github/workflows/ci.yml`. Push a `v*` tag to publish a GitHub Release, or run the release workflow manually:

```bash
git tag v1.0.12
git push origin v1.0.12
```

A manual `workflow_dispatch` run only rebuilds the installers and stores them as a workflow artifact — it does **not** create a GitHub Release or commit binaries to the repository.

Pushing a `v*` tag creates the GitHub Release and attaches all release artifacts. Installer binaries are kept out of the source repository.

## FAQ

**Is SnapGit free? Do I need to activate it?** Yes — SnapGit is 100% free and open source (Apache-2.0). There is no account, serial number, activation step, trial period or paid tier; all features are usable immediately after installation.

**The macOS app says it is damaged / cannot be opened.** The build is not notarized — see the [Mac](#mac) section for the `xattr` command.

**Where are the Tags / Submodules panels?** Both hidden by default. **View → Tags** / **View → Submodules** toggles each one, and the setting is remembered across restarts.

**Why does a file show as modified when its content looks unchanged?** SnapGit compares the file with the EOL format Git expects (`core.autocrlf` / `core.eol`), not with the HEAD blob; check the EOL hint in the diff header.

## License

[Apache License 2.0](LICENSE).

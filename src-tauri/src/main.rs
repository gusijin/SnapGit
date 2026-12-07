#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Write};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant};
use tauri::command;

use git2::{BranchType, DiffOptions, Repository, Status, StatusOptions};
#[allow(unused_imports)]
use tauri::{
    AppHandle, Emitter, Listener, Manager, Runtime, TitleBarStyle, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Window,
};

// openssl 仅在 macOS/Linux 作为 vendored 依赖引入，为 git2/libgit2-sys 提供静态链接的 OpenSSL。
// 显式引用以满足 cargo 的 unused_dependencies 检查，避免 clippy -D warnings 误报。
#[cfg(any(target_os = "macos", target_os = "linux"))]
use openssl as _;

type Result<T> = std::result::Result<T, String>;

/// 前端当前主题。macOS 原生标题栏不随 CSS 变量切换，需据此同步窗口背景色。
pub(crate) struct NativeThemeState {
    pub(crate) dark: AtomicBool,
}

/// macOS 原生标题栏条带色，对齐 TitleBar.vue 的 --bg-tertiary：
/// 浅色 #e2e8f0，深色 #334155。
#[cfg(target_os = "macos")]
pub(crate) fn native_titlebar_color(dark: bool) -> tauri::window::Color {
    if dark {
        tauri::window::Color::from((51, 65, 85, 255))
    } else {
        tauri::window::Color::from((226, 232, 240, 255))
    }
}

/// 前端主题初始化/切换时调用：记录偏好并同步所有窗口的原生标题栏颜色。
#[command]
// 必须与 generate_handler! 同模块：私有可见性可避免 Tauri 给包装宏加 #[macro_export]，
// 否则宏会在 crate 根重复定义（E0255）。
fn set_native_theme(app: AppHandle, dark: bool) -> Result<()> {
    app.state::<NativeThemeState>()
        .dark
        .store(dark, Ordering::Relaxed);

    #[cfg(target_os = "macos")]
    {
        let color = native_titlebar_color(dark);
        for window in app.webview_windows().values() {
            let _ = window.set_background_color(Some(color));
        }
    }

    Ok(())
}

mod git_core;

mod models;

mod repository;

mod history;

mod mutations;

mod checkout;

mod scan;

mod diff;

mod hunks;

mod operations;

mod stash_submodules;

mod tags;

mod edit_menu;

mod archaeology;

mod compare;

#[cfg(target_os = "macos")]
mod native_menu;

pub(crate) use archaeology::*;
pub(crate) use checkout::*;
pub(crate) use compare::*;
pub(crate) use diff::*;
pub(crate) use edit_menu::*;
pub(crate) use git_core::*;
pub(crate) use history::*;
pub(crate) use hunks::*;
pub(crate) use models::*;
pub(crate) use mutations::*;
pub(crate) use operations::*;
pub(crate) use repository::*;
pub(crate) use scan::*;
pub(crate) use stash_submodules::*;
pub(crate) use tags::*;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            // 主题状态必须在窗口创建前注册：新建编辑窗口时按已保存主题取原生标题栏颜色。
            app.manage(NativeThemeState {
                dark: AtomicBool::new(false),
            });

            // 主窗口：macOS 保留系统标题栏（红黄绿交通灯），其余平台无边框 +
            // 前端自定义标题栏（TitleBar.vue）。conf.json 不再定义此窗口，避免
            // decorations:false 误把 macOS 交通灯也关掉（与编辑窗口保持一致的平台区分）。
            // macOS 用 Transparent 标题栏样式：原生透明标题栏，本身可拖拽（无需前端拖拽区），
            // 用窗口背景色 (= 应用头部色) 把原生标题栏染成与应用头部一致，视觉无缝；
            // 切主题时前端调用 set_native_theme 重设该颜色（原生标题栏不跟随 CSS）。
            // 不使用 Overlay：Overlay 的 fullsize 内容视图会把顶部事件截走、且 hidden_title 后
            // 不响应拖拽，导致窗口无法拖动。
            #[cfg(target_os = "macos")]
            let _main =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("SnapGit")
                    .inner_size(1200.0, 800.0)
                    .resizable(true)
                    .title_bar_style(TitleBarStyle::Transparent)
                    .hidden_title(true)
                    .background_color(native_titlebar_color(false))
                    .build()?;

            #[cfg(not(target_os = "macos"))]
            let _main = {
                let builder =
                    WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                        .title("SnapGit")
                        .inner_size(1200.0, 800.0)
                        .resizable(true)
                        .decorations(false)
                        // WebView2 冷启动要几秒才出首帧，期间整窗显示窗口背景色。
                        // 设为应用头部色 #e2e8f0（与 macOS 一致），避免「启动后全白几秒」的割裂感。
                        .background_color(tauri::window::Color::from((226, 232, 240, 255)));

                // Windows：WebView2 走软件渲染，绕开老显卡驱动（AMD 2020 版 + Win11 24H2）
                // 偶发的 GPU 渲染挂起导致的整窗纯色白屏。该 API 在 macOS/Linux 不受支持，
                // 因此只在 Windows 追加；wry 默认的 --disable-features 会被本方法覆盖，
                // 需原样带上，否则 WebView2 组件行为会悄悄变化。
                #[cfg(target_os = "windows")]
                let builder = builder.additional_browser_args(
                    "--disable-gpu --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection",
                );

                builder.build()?
            };

            // macOS: 使用系统原生菜单栏（显示在屏幕顶部）
            // Windows/Linux: 不设置原生菜单，由前端 Vue 组件 MenuBar.vue 渲染窗口内菜单栏
            #[cfg(target_os = "macos")]
            {
                // 构建菜单、转发点击事件、监听前端 menu-state 状态快照，全部在 native_menu.rs
                native_menu::setup_native_menu(&app.handle())?;
            }

            // Windows/Linux: 默认无原生窗口菜单，前端 MenuBar.vue 负责渲染
            #[cfg(not(target_os = "macos"))]
            {
                let _ = app.get_webview_window("main");
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // 拦截主窗口关闭：统一交给前端决定——有 Git 操作在跑则弹确认框，
            // 空闲则前端调 destroy() 直接退出。防止前端监听失效导致关不掉，
            // 只拦 "main"，编辑窗口关闭不受影响。
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.emit("close-requested", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            is_git_busy,
            open_repository,
            init_repository,
            get_commits,
            get_branches,
            get_initial_data,
            get_remotes,
            get_upstream,
            get_file_status,
            stage_file,
            stage_files,
            unstage_file,
            unstage_files,
            discard_file,
            commit,
            push,
            get_remote_url,
            save_credentials,
            save_github_token,
            get_repo_config,
            checkout_branch,
            checkout_remote_branch,
            pull_branch,
            pull_with_strategy,
            fetch_all_silent,
            finish_merge,
            continue_rebase,
            abort_merge,
            abort_rebase,
            clone_repository,
            add_remote,
            create_branch,
            get_current_branch,
            merge_branch,
            rename_branch,
            delete_branch,
            delete_remote_branch,
            check_remote_branch_deletable,
            open_folder_dialog,
            open_file_dialog,
            open_in_terminal,
            open_in_file_manager,
            set_ssh_key_path,
            set_user_identity,
            detect_git,
            load_recent_repositories,
            save_recent_repository,
            remove_recent_repository,
            scan_projects,
            get_file_tree,
            get_file_diff,
            get_file_blame,
            get_file_history,
            get_file_history_diff,
            compare_branches,
            get_compare_file_diff,
            get_commit_files,
            get_conflict_file,
            read_working_file,
            write_file_content,
            open_edit_window,
            close_edit_window,
            get_edit_args,
            stash_create,
            stash_list,
            stash_apply,
            stash_drop,
            list_submodules,
            add_submodule,
            update_submodules,
            update_submodule,
            sync_submodules,
            remove_submodule,
            list_tags,
            list_remote_tags,
            create_tag,
            delete_tag,
            push_tag,
            fetch_tags,
            checkout_tag,
            get_file_hunks,
            apply_hunks,
            amend_commit,
            reset_repository,
            cherry_pick_commit,
            revert_commit,
            get_operation_state,
            continue_operation,
            abort_operation,
            stash_pop,
            stash_rename,
            set_native_theme,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod diff_tests;

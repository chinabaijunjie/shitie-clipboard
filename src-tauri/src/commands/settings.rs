//! 设置 command — 暴露给前端 invoke 的设置读写接口
//!
//! 两层结构(与 clipboard.rs 一致):
//! - 核心逻辑(接 AppHandle/State):可测
//! - command 包装(接 State):薄转发
//!
//! command:
//! - get_settings:读当前设置
//! - update_settings:写设置 + 联动(改快捷键→unregister/register,改自启→enable/disable)

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::Connection;
use tauri::State;

use crate::error::{codes, AppError};
use crate::settings::{self, Settings};
use crate::storage::cleanup;

/// 判断快捷键是否变化(纯函数,可单测)。
pub fn shortcut_changed(old: &Settings, new: &Settings) -> bool {
    old.shortcut != new.shortcut
}

/// 判断是否需要触发自动清理(retention 或 capacity 任一启用)(纯函数,可单测)。
pub fn should_run_cleanup(retention_days: i64, max_storage_mb: i64) -> bool {
    retention_days > 0 || max_storage_mb > 0
}

/// 三个上限(保留天数 / 容量 MB / 条数)任一变化即视为「变了」(纯函数,可单测)。
pub fn cleanup_limits_changed(old: &Settings, new: &Settings) -> bool {
    old.retention_days != new.retention_days
        || old.max_storage_mb != new.max_storage_mb
        || old.max_items != new.max_items
}

/// 设置保存后的联动:上限变了就立刻按新设置清一次。
///
/// 返回被删条目的 id 列表:上限没变 → `Ok(None)`(不动库);清理跑了 →
/// `Ok(Some(ids))`(可能为空 = 跑了但没删任何条目)。调用方拿到 `Some` 后发
/// `clipboard://removed`(事务提交成功之后才发;失败/回滚走 Err,不发),
/// 前端据此把面板列表里的对应行剔掉。
/// 清理失败**不回滚设置**(设置已持久化成功),报 `SETTINGS_CLEANUP_FAILED`——
/// 文案要说清「设置已保存」,别让用户以为没存上。
pub fn cleanup_after_settings_update(
    conn: &Connection,
    old: &Settings,
    new: &Settings,
    images_dir: &Path,
) -> Result<Option<Vec<i64>>, AppError> {
    if !cleanup_limits_changed(old, new) {
        return Ok(None);
    }
    let outcome = cleanup::run_cleanup(
        conn,
        new.retention_days,
        new.max_storage_mb,
        new.max_items,
        images_dir,
    )
    .map_err(|e| {
        log::error!("[settings] 按新上限清理失败: {} {}", e.code, e.message);
        AppError::new(
            codes::SETTINGS_CLEANUP_FAILED,
            format!("设置已保存，但按新上限清理失败：{}", e.message),
        )
    })?;
    Ok(Some(outcome.removed_ids))
}

/// 读取设置的完整快照(命令路径专用)。
///
/// 🔒 锁中毒契约:返回 `SETTINGS_LOAD_FAILED` 错误而不是 panic——命令路径上的
/// panic 会炸掉整个 Tauri 应用(v2.0.0 教训:回填命令里一次 panic 让进程整体退出,
/// 常驻的应用直接消失,要用户手动重新启动)。读设置失败最多让前端拿到一次报错,
/// 代价远小于进程崩溃。
/// (watcher 路径与此相反:锁中毒按兜底值继续跑,见 clipboard/handler.rs 的
/// `read_settings_or`——监听线程崩不起,也无需向上传播。)
fn read_settings_snapshot(settings: &Mutex<Settings>) -> Result<Settings, AppError> {
    settings.lock().map(|guard| guard.clone()).map_err(|_| {
        log::error!("[settings] Settings Mutex 中毒,读取设置失败");
        AppError::new(
            codes::SETTINGS_LOAD_FAILED,
            "设置状态异常(读取失败),请重启应用",
        )
    })
}

/// 获取设置更新用的锁守卫(命令路径专用)。
///
/// 🔒 锁中毒契约:同 [`read_settings_snapshot`],命令路径不 panic、向上传播
/// `SETTINGS_UPDATE_FAILED`,由前端提示用户重启;watcher 路径才兜底
/// (clipboard/handler.rs 的 `read_settings_or`)。
fn lock_settings_for_update(settings: &Mutex<Settings>) -> Result<MutexGuard<'_, Settings>, AppError> {
    settings.lock().map_err(|_| {
        log::error!("[settings] Settings Mutex 中毒,更新设置失败");
        AppError::new(
            codes::SETTINGS_UPDATE_FAILED,
            "设置状态异常(保存失败),请重启应用",
        )
    })
}

/// 读当前设置。
#[tauri::command]
pub fn get_settings(state: State<'_, crate::AppState>) -> Result<Settings, AppError> {
    read_settings_snapshot(state.settings())
}

/// 快捷键这一侧的插件动作(注册/注销),由调用方传入:
/// 命令里传全局快捷键插件的真实现,测试里传可控假实现。
trait ShortcutActions {
    fn unregister(&self, shortcut: &str) -> Result<(), String>;
    fn register(&self, shortcut: &str) -> Result<(), String>;
}

/// 命令路径的真实现:转发给全局快捷键插件。
struct PluginShortcutActions<'a> {
    app: &'a tauri::AppHandle,
}

impl ShortcutActions for PluginShortcutActions<'_> {
    fn unregister(&self, shortcut: &str) -> Result<(), String> {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        self.app
            .global_shortcut()
            .unregister(shortcut)
            .map_err(|e| e.to_string())
    }

    fn register(&self, shortcut: &str) -> Result<(), String> {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        self.app
            .global_shortcut()
            .register(shortcut)
            .map_err(|e| e.to_string())
    }
}

/// 快捷键这一侧的改动:注销旧的 → 注册新的 → 保存;新的注册失败或保存失败,都把
/// 注册恢复成旧快捷键。
///
/// 三个动作由调用方传入:`actions` 管注册/注销(命令里传插件真实现,测试里传假实现),
/// `save` 是设置持久化。返回 `Err((错误, 状态值))` 时,调用方把状态值写进
/// 「快捷键注册状态」——按回滚是否成功决定(见 [`shortcut_error_after_failed_change`])。
/// 本函数不改设置,返回 Err 时内存与 settings.json 都保持旧值。
fn apply_shortcut_change(
    old: &str,
    new: &str,
    actions: &dyn ShortcutActions,
    save: impl FnOnce() -> Result<(), AppError>,
) -> Result<(), (AppError, Option<String>)> {
    // 注销旧快捷键(忽略错误:旧快捷键可能已被系统其他 app 占用导致未注册成功)
    let _ = actions.unregister(old);

    // 注册新快捷键
    if let Err(e) = actions.register(new) {
        let status = rollback_registration(old, actions);
        return Err((
            AppError::new(
                codes::SHORTCUT_REGISTER_FAILED,
                format!("注册快捷键 {new} 失败: {e}"),
            ),
            status,
        ));
    }

    // 持久化设置;保存失败 → 注销新值 + 注册回旧值,仍返回保存那个错误
    if let Err(e) = save() {
        if let Err(ue) = actions.unregister(new) {
            log::error!("[shortcut] 回滚时注销新快捷键 {new} 失败: {ue}");
        }
        let status = rollback_registration(old, actions);
        return Err((e, status));
    }

    Ok(())
}

/// 把注册恢复成旧快捷键,并算出「快捷键注册状态」该记的值(回滚成功 → None)。
fn rollback_registration(old: &str, actions: &dyn ShortcutActions) -> Option<String> {
    let rollback = actions.register(old);
    let status = shortcut_error_after_failed_change(old, rollback);
    if let Some(ref re) = status {
        log::error!("[shortcut] 回滚旧快捷键 {} 也失败: {re}", old);
    }
    status
}

/// 命令路径的快捷键联动:编排注册/注销/保存,并把「快捷键注册状态」写进 AppState。
/// 成功 → 清空;失败 → 写编排算出的状态,错误向上传。
fn shortcut_change_in_command(
    app: &tauri::AppHandle,
    state: &crate::AppState,
    old_shortcut: &str,
    new_shortcut: &str,
    save: impl FnOnce() -> Result<(), AppError>,
) -> Result<(), AppError> {
    let actions = PluginShortcutActions { app };
    match apply_shortcut_change(old_shortcut, new_shortcut, &actions, save) {
        Ok(()) => {
            set_shortcut_error(state, None);
            Ok(())
        }
        Err((e, status)) => {
            set_shortcut_error(state, status);
            Err(e)
        }
    }
}

/// 写「快捷键注册状态」。锁中毒按兜底值继续:状态只是给人看的提示,不该让命令失败。
fn set_shortcut_error(state: &crate::AppState, error: Option<String>) {
    match state.shortcut_error().lock() {
        Ok(mut guard) => *guard = error,
        Err(_) => log::error!("[shortcut] 快捷键状态 Mutex 中毒,更新失败"),
    }
}

/// 新快捷键注册失败之后,「快捷键注册状态」该记什么(纯函数,可单测)。
///
/// 设置已经(将要)回滚成旧快捷键,所以状态取决于旧快捷键能否注册回来:
/// 回滚成功 → None(已注册);回滚也失败 → Some(旧快捷键注册失败的原因)。
fn shortcut_error_after_failed_change(
    old_shortcut: &str,
    rollback: Result<(), String>,
) -> Option<String> {
    rollback
        .err()
        .map(|re| format!("注册快捷键 {old_shortcut} 失败: {re}"))
}

/// 更新设置(完整替换语义)。
///
/// 联动副作用:
/// - shortcut 变化 → unregister 旧快捷键 + register 新快捷键
/// - 上限(保留天数 / 容量 / 条数)变化 → 立刻按新设置清一次;清理失败不回滚设置,
///   返回 `SETTINGS_CLEANUP_FAILED`(文案说明「设置已保存」)
/// - autostart 由前端直接调 autostart 插件(不走 update_settings),此处不管
///
/// ⚠️ 快捷键注册或保存失败时,注册回滚成旧快捷键 + 返回错误;结果同步进「快捷键注册状态」。
///
/// 🔒 并发安全(C1 修复):整个「读旧值 + unregister/register + save + 写内存」
/// 纳入一次 settings Mutex 锁保护,避免并发调用导致 unregister/register 交错。
#[tauri::command]
pub fn update_settings(
    app: tauri::AppHandle,
    state: State<'_, crate::AppState>,
    new_settings: Settings,
) -> Result<Settings, AppError> {
    // 整个临界区持锁:读旧值 → 快捷键联动 → 持久化 → 写内存
    let mut current = lock_settings_for_update(state.settings())?;

    let old_settings = current.clone();

    // 快捷键变化时:注销旧 + 注册新 + 保存(失败则回滚注册),状态同步到「快捷键注册状态」;
    // 没变时只保存设置
    if shortcut_changed(&old_settings, &new_settings) {
        shortcut_change_in_command(
            &app,
            &state,
            &old_settings.shortcut,
            &new_settings.shortcut,
            || settings::save_settings(&app, &new_settings),
        )?;
    } else {
        // 持久化到 settings.json
        settings::save_settings(&app, &new_settings)?;
    }

    // 更新内存中的设置
    *current = new_settings.clone();
    drop(current); // 显式释放锁(虽然 drop guard 也行,这里清晰)

    // 联动:上限变了就立刻按新设置清一次(放锁之后做,别挡住监听线程读设置);
    // 有真删掉的条目 → 发 clipboard://removed(空列表时事件层不发),前端把对应行剔掉
    let conn = state.db()?;
    if let Some(removed_ids) = cleanup_after_settings_update(
        &conn,
        &old_settings,
        &new_settings,
        state.images_dir(),
    )? {
        crate::clipboard::events::emit_clipboard_removed(&app, &removed_ids);
    }

    log::info!(
        "[settings] 更新设置: shortcut={} launch_visible={} max_items={} retention_days={} max_storage_mb={} hide_on_blur={}",
        new_settings.shortcut,
        new_settings.launch_visible,
        new_settings.max_items,
        new_settings.retention_days,
        new_settings.max_storage_mb,
        new_settings.hide_on_blur
    );

    Ok(new_settings)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use crate::storage::init_db_in_memory;

    fn make_settings(shortcut: &str) -> Settings {
        Settings {
            shortcut: shortcut.to_string(),
            ..Settings::default()
        }
    }

    #[test]
    fn shortcut_changed_detects_difference() {
        let old = make_settings("Cmd+Shift+V");
        let new = make_settings("Cmd+Shift+Q");
        assert!(shortcut_changed(&old, &new));
    }

    #[test]
    fn shortcut_unchanged_returns_false() {
        let old = make_settings("Cmd+Shift+V");
        let new = make_settings("Cmd+Shift+V");
        assert!(!shortcut_changed(&old, &new));
    }

    #[test]
    fn shortcut_changed_other_fields_dont_matter() {
        let old = Settings {
            shortcut: "Cmd+Shift+V".into(),
            max_items: 50,
            ..Settings::default()
        };
        let new = Settings {
            shortcut: "Cmd+Shift+V".into(),
            max_items: 200,
            ..Settings::default()
        };
        assert!(!shortcut_changed(&old, &new), "只改 max_items,shortcut 没变");
    }

    #[test]
    fn should_run_cleanup_both_zero_returns_false() {
        assert!(!should_run_cleanup(0, 0));
    }

    #[test]
    fn should_run_cleanup_retention_only() {
        assert!(should_run_cleanup(7, 0));
    }

    #[test]
    fn should_run_cleanup_capacity_only() {
        assert!(should_run_cleanup(0, 50));
    }

    #[test]
    fn should_run_cleanup_both_enabled() {
        assert!(should_run_cleanup(7, 50));
    }

    // ===== 保存设置后的联动清理(调小上限立刻清一次) =====

    #[test]
    fn cleanup_limits_changed_only_when_a_limit_changes() {
        let old = make_settings("Cmd+Shift+V");

        // 三个上限任一变化 → true(调大、调小都算)
        let new = Settings {
            max_storage_mb: 50,
            ..make_settings("Cmd+Shift+V")
        };
        assert!(cleanup_limits_changed(&old, &new), "容量调大 → true");
        let new = Settings {
            max_storage_mb: 5,
            ..make_settings("Cmd+Shift+V")
        };
        assert!(cleanup_limits_changed(&old, &new), "容量调小 → true");
        let new = Settings {
            retention_days: 7,
            ..make_settings("Cmd+Shift+V")
        };
        assert!(cleanup_limits_changed(&old, &new), "保留天数变化 → true");
        let new = Settings {
            max_items: 100,
            ..make_settings("Cmd+Shift+V")
        };
        assert!(cleanup_limits_changed(&old, &new), "条数上限变化 → true");

        // 只改非上限字段 → false
        let new = Settings {
            shortcut: "Cmd+Shift+Q".into(),
            ..make_settings("Cmd+Shift+V")
        };
        assert!(!cleanup_limits_changed(&old, &new), "只改 shortcut → false");
        let new = Settings {
            hide_on_blur: !old.hide_on_blur,
            ..make_settings("Cmd+Shift+V")
        };
        assert!(!cleanup_limits_changed(&old, &new), "只改 hide_on_blur → false");
        let new = Settings {
            theme: "light".into(),
            ..make_settings("Cmd+Shift+V")
        };
        assert!(!cleanup_limits_changed(&old, &new), "只改 theme → false");
        let new = Settings {
            window_opacity: 50,
            ..make_settings("Cmd+Shift+V")
        };
        assert!(!cleanup_limits_changed(&old, &new), "只改 window_opacity → false");

        // 完全相同 → false
        assert!(!cleanup_limits_changed(&old, &old), "完全相同 → false");
    }

    // ----- 夹具:内存库 + 三条各 2MB 的纯文本条目 -----

    /// 内存库 + 三条条目(title/last_copied_at:A=1000 / B=2000 / C=3000),
    /// 每条一行纯文本格式、size = 2_000_000(不写真文件,只让容量算法有数可算)。
    /// 格式行不带 file_path → 清理不会碰图片目录,images_dir 传 Path::new("") 即可。
    fn db_with_three_2mb_items() -> Connection {
        let conn = init_db_in_memory().expect("内存 DB 初始化应成功");
        for (title, last_copied_at) in [("A", 1000), ("B", 2000), ("C", 3000)] {
            conn.execute(
                "INSERT INTO clipboard_items (first_copied_at, last_copied_at, copy_count, title, content_kind) \
                 VALUES (?1, ?2, 1, ?3, 'text')",
                params![last_copied_at, last_copied_at, title],
            )
            .expect("插入条目应成功");
            let item_id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO clipboard_formats (item_id, uti, data_blob, file_path, size) \
                 VALUES (?1, 'public.utf8-plain-text', NULL, NULL, 2000000)",
                params![item_id],
            )
            .expect("插入格式行应成功");
        }
        conn
    }

    /// 剩余条目的 title 列表(按 title 升序,断言稳定)。
    fn remaining_titles(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT title FROM clipboard_items ORDER BY title ASC")
            .expect("prepare 查剩余 title 应成功");
        stmt.query_map([], |r| r.get::<_, String>(0))
            .expect("查剩余 title 应成功")
            .filter_map(Result::ok)
            .collect()
    }

    /// 按 title 查条目 id(夹具里 title 唯一;断言被删 id 用,须在删除前读)。
    fn id_of_title(conn: &Connection, title: &str) -> i64 {
        conn.query_row(
            "SELECT id FROM clipboard_items WHERE title = ?1",
            params![title],
            |r| r.get(0),
        )
        .expect("按 title 查 id 应成功")
    }

    #[test]
    fn cleanup_after_update_noop_when_limits_unchanged() {
        let conn = db_with_three_2mb_items();
        let old = make_settings("Cmd+Shift+V"); // 容量 0 = 不限
        let new = make_settings("Cmd+Shift+V");

        let removed =
            cleanup_after_settings_update(&conn, &old, &new, Path::new("")).expect("上限没变应 Ok");
        assert_eq!(removed, None, "上限没变 → 返回 None(没跑清理,不动库)");
        assert_eq!(remaining_titles(&conn), vec!["A", "B", "C"], "三条都还在");
    }

    #[test]
    fn cleanup_after_update_lowers_storage_limit_deletes_oldest_first() {
        let conn = db_with_three_2mb_items();
        let old = make_settings("Cmd+Shift+V"); // 容量 0 = 不限
        let new = Settings {
            max_storage_mb: 5,
            ..make_settings("Cmd+Shift+V")
        };

        // 删前把 id 记下来(删除后查不到)
        let id_a = id_of_title(&conn, "A");

        let removed = cleanup_after_settings_update(&conn, &old, &new, Path::new(""))
            .expect("按新上限清理应成功");
        assert_eq!(removed, Some(vec![id_a]), "上限变了 → Some(被删的 id):真删掉的只有最旧的 A");
        // 三条共 6_000_000 字节,5 MB = 5_242_880,超 757_120 → 删最旧一条(放出 2_000_000)即够,停手
        assert_eq!(
            remaining_titles(&conn),
            vec!["B", "C"],
            "最旧的 A(last_copied_at=1000)没了,剩两条"
        );
        let total =
            crate::storage::cleanup::total_storage_bytes(&conn).expect("查剩余总容量应成功");
        assert!(total <= 5 * 1024 * 1024, "剩余 SUM(size) 应 ≤ 5 MB,实际 {total}");
        assert_eq!(total, 4_000_000, "剩 B/C 两条,各 2MB");
    }

    #[test]
    fn cleanup_after_update_limit_below_one_item_deletes_all_unpinned() {
        let conn = db_with_three_2mb_items();
        let old = make_settings("Cmd+Shift+V"); // 容量 0 = 不限
        let new = Settings {
            max_storage_mb: 1,
            ..make_settings("Cmd+Shift+V")
        };

        let id_a = id_of_title(&conn, "A");
        let id_b = id_of_title(&conn, "B");
        let id_c = id_of_title(&conn, "C");

        let removed = cleanup_after_settings_update(&conn, &old, &new, Path::new(""))
            .expect("按新上限清理应成功");
        // 1 MB = 1_048_576,超 4_951_424 → 每条 2MB,删两条只放出 4_000_000 仍不够 → 三条全删
        assert_eq!(
            removed,
            Some(vec![id_a, id_b, id_c]),
            "Some(三条 id,按删除顺序从最旧开始)"
        );
        assert_eq!(
            remaining_titles(&conn),
            Vec::<String>::new(),
            "三条全没了(每条 2 MB,单条就超 1 MB)"
        );
    }

    #[test]
    fn cleanup_after_update_pinned_item_survives() {
        let conn = db_with_three_2mb_items();
        // 置顶最新那条(C,last_copied_at = 3000)
        conn.execute("UPDATE clipboard_items SET pinned = 1 WHERE title = 'C'", [])
            .expect("置顶应成功");
        let old = make_settings("Cmd+Shift+V"); // 容量 0 = 不限
        let new = Settings {
            max_storage_mb: 1,
            ..make_settings("Cmd+Shift+V")
        };

        let id_a = id_of_title(&conn, "A");
        let id_b = id_of_title(&conn, "B");

        let removed = cleanup_after_settings_update(&conn, &old, &new, Path::new(""))
            .expect("按新上限清理应成功");
        assert_eq!(removed, Some(vec![id_a, id_b]), "Some(被删的 id):置顶的 C 不在其中");
        assert_eq!(remaining_titles(&conn), vec!["C"], "只剩置顶那一条");
    }

    #[test]
    fn cleanup_after_update_failure_reports_saved_settings() {
        let conn = db_with_three_2mb_items();
        // 触发器让所有 DELETE 都失败 → 清理事务回滚,条目全保留
        conn.execute_batch(
            "CREATE TRIGGER fail_delete BEFORE DELETE ON clipboard_items \
             BEGIN SELECT RAISE(ABORT, 'boom'); END;",
        )
        .expect("建触发器应成功");
        let old = make_settings("Cmd+Shift+V"); // 容量 0 = 不限
        let new = Settings {
            max_storage_mb: 1,
            ..make_settings("Cmd+Shift+V")
        };

        let err = cleanup_after_settings_update(&conn, &old, &new, Path::new("")).unwrap_err();
        assert_eq!(
            err.code, codes::SETTINGS_CLEANUP_FAILED,
            "应报 SETTINGS_CLEANUP_FAILED,而不是吞掉或归 UNKNOWN"
        );
        assert!(
            err.message.contains("设置已保存"),
            "文案要说清「设置已保存」,实际: {}",
            err.message
        );
        assert_eq!(
            remaining_titles(&conn),
            vec!["A", "B", "C"],
            "清理事务回滚,三条都还在"
        );
    }

    // ===== 命令路径锁中毒测试(不 panic,向上传播错误) =====

    #[test]
    fn read_settings_snapshot_poisoned_returns_settings_load_failed() {
        let err = read_settings_snapshot(&crate::test_support::poisoned_settings_mutex())
            .unwrap_err();
        assert_eq!(
            err.code,
            codes::SETTINGS_LOAD_FAILED,
            "锁中毒读取应返回 SETTINGS_LOAD_FAILED,而不是 panic"
        );
    }

    #[test]
    fn read_settings_snapshot_healthy_returns_copy() {
        let s = make_settings("Cmd+Shift+V");
        let mutex = Mutex::new(s);
        let snapshot = read_settings_snapshot(&mutex).expect("健康锁应读取成功");
        let in_lock = mutex.lock().expect("测试辅助:读锁内值").clone();
        assert_eq!(
            snapshot, in_lock,
            "快照应与锁内设置相等(完整副本,不是部分字段)"
        );
    }

    #[test]
    fn lock_settings_for_update_poisoned_returns_settings_update_failed() {
        let err =
            lock_settings_for_update(&crate::test_support::poisoned_settings_mutex()).unwrap_err();
        assert_eq!(
            err.code,
            codes::SETTINGS_UPDATE_FAILED,
            "锁中毒更新应返回 SETTINGS_UPDATE_FAILED,而不是 panic"
        );
    }

    #[test]
    fn lock_settings_for_update_healthy_allows_write() {
        let mutex = Mutex::new(Settings::default());
        {
            let mut guard = lock_settings_for_update(&mutex).expect("健康锁应获取成功");
            guard.max_items = 200;
        }
        assert_eq!(
            mutex.lock().expect("测试辅助:读锁内值").max_items,
            200,
            "经守卫写入的值应落进锁内设置"
        );
    }

    // ===== 快捷键注册状态(改快捷键失败后的状态归因)=====

    #[test]
    fn shortcut_error_after_failed_change_rollback_ok_is_none() {
        let status = shortcut_error_after_failed_change("Cmd+Shift+V", Ok(()));
        assert_eq!(
            status, None,
            "回滚成功 → 设置已回到旧快捷键且注册回来了 → 状态应为 None(已注册)"
        );
    }

    #[test]
    fn shortcut_error_after_failed_change_rollback_failed_keeps_reason() {
        let status = shortcut_error_after_failed_change("Cmd+X", Err("占用".to_string()));
        assert_eq!(
            status,
            Some("注册快捷键 Cmd+X 失败: 占用".to_string()),
            "回滚也失败 → 状态应记下旧快捷键注册失败的原因"
        );
    }

    // ===== 快捷键编排:注册 / 注销 / 保存(假实现,不碰真插件)=====

    /// 可控假实现:记录每次调用;register 按剧本逐项返回(剧本耗尽或为空 → 成功)。
    struct FakeShortcutActions {
        calls: RefCell<Vec<String>>,
        /// 第 n 次 register 取第 n 项:None = 成功,Some(e) = 失败并返回 e
        register_script: RefCell<VecDeque<Option<String>>>,
    }

    impl FakeShortcutActions {
        /// 全部动作都成功。
        fn all_ok() -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                register_script: RefCell::new(VecDeque::new()),
            }
        }

        /// register 按剧本失败(剧本按 register 调用次序消费,耗尽后恢复成功)。
        fn with_register_script(script: Vec<Option<&str>>) -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                register_script: RefCell::new(
                    script.into_iter().map(|e| e.map(str::to_string)).collect(),
                ),
            }
        }

        /// 调用序列快照(「动作 快捷键」列表,按发生顺序)。
        fn calls(&self) -> Vec<String> {
            self.calls.borrow().clone()
        }
    }

    impl ShortcutActions for FakeShortcutActions {
        fn unregister(&self, shortcut: &str) -> Result<(), String> {
            self.calls.borrow_mut().push(format!("unregister {shortcut}"));
            Ok(())
        }

        fn register(&self, shortcut: &str) -> Result<(), String> {
            self.calls.borrow_mut().push(format!("register {shortcut}"));
            match self.register_script.borrow_mut().pop_front() {
                Some(Some(e)) => Err(e),
                _ => Ok(()),
            }
        }
    }

    #[test]
    fn apply_shortcut_change_save_failure_rolls_back_registration() {
        let actions = FakeShortcutActions::all_ok();
        let save_err = AppError::new(codes::SETTINGS_UPDATE_FAILED, "磁盘写不进");

        let result =
            apply_shortcut_change("Cmd+Shift+V", "Cmd+Shift+Q", &actions, || Err(save_err));

        let (err, status) = result.unwrap_err();
        assert_eq!(
            err.code, codes::SETTINGS_UPDATE_FAILED,
            "返回的应是保存那个错误,不是注册错误"
        );
        assert_eq!(err.message, "磁盘写不进", "保存错误的文案原样透传,不改写");
        assert_eq!(status, None, "回滚成功(旧值注册回来)→ 状态 None");
        assert_eq!(
            actions.calls(),
            vec![
                "unregister Cmd+Shift+V",
                "register Cmd+Shift+Q",
                "unregister Cmd+Shift+Q",
                "register Cmd+Shift+V",
            ],
            "保存失败 → 注销新值 + 注册回旧值,调用序列要完整"
        );
    }

    #[test]
    fn apply_shortcut_change_save_failure_with_failed_rollback_keeps_reason() {
        // 第 1 次 register(新值)成功,第 2 次(回滚旧值)失败
        let actions = FakeShortcutActions::with_register_script(vec![None, Some("被占用")]);
        let save_err = AppError::new(codes::SETTINGS_UPDATE_FAILED, "磁盘写不进");

        let (err, status) =
            apply_shortcut_change("Cmd+X", "Cmd+Y", &actions, || Err(save_err)).unwrap_err();

        assert_eq!(
            err.code, codes::SETTINGS_UPDATE_FAILED,
            "回滚失败也不改变返回的错误:仍是保存那个"
        );
        assert_eq!(
            status,
            Some("注册快捷键 Cmd+X 失败: 被占用".to_string()),
            "回滚也失败 → 状态记下旧值注册失败的原因"
        );
        assert_eq!(
            actions.calls(),
            vec![
                "unregister Cmd+X",
                "register Cmd+Y",
                "unregister Cmd+Y",
                "register Cmd+X",
            ],
            "保存失败 → 仍要尝试注销新值 + 注册回旧值"
        );
    }

    #[test]
    fn apply_shortcut_change_register_failure_rolls_back_and_reports_register_failed() {
        // 第 1 次 register(新值)失败,回滚(旧值)成功
        let actions = FakeShortcutActions::with_register_script(vec![Some("热键冲突")]);

        let (err, status) =
            apply_shortcut_change("Cmd+Shift+V", "Cmd+Shift+Q", &actions, || Ok(())).unwrap_err();

        assert_eq!(
            err.code, codes::SHORTCUT_REGISTER_FAILED,
            "注册失败报 SHORTCUT_REGISTER_FAILED"
        );
        assert_eq!(err.message, "注册快捷键 Cmd+Shift+Q 失败: 热键冲突");
        assert_eq!(status, None, "回滚成功 → 状态 None");
        assert_eq!(
            actions.calls(),
            vec![
                "unregister Cmd+Shift+V",
                "register Cmd+Shift+Q",
                "register Cmd+Shift+V",
            ],
            "注册新值失败 → 直接回滚旧值,不去注销没注册上的新值"
        );
    }

    #[test]
    fn apply_shortcut_change_register_failure_with_failed_rollback_keeps_reason() {
        // 第 1 次 register(新值)失败,回滚(旧值)也失败
        let actions =
            FakeShortcutActions::with_register_script(vec![Some("热键冲突"), Some("被占用")]);

        let (err, status) =
            apply_shortcut_change("Cmd+X", "Cmd+Y", &actions, || Ok(())).unwrap_err();

        assert_eq!(err.code, codes::SHORTCUT_REGISTER_FAILED);
        assert_eq!(err.message, "注册快捷键 Cmd+Y 失败: 热键冲突");
        assert_eq!(
            status,
            Some("注册快捷键 Cmd+X 失败: 被占用".to_string()),
            "回滚也失败 → 状态记下旧值注册失败的原因"
        );
    }

    #[test]
    fn apply_shortcut_change_success_has_no_extra_calls() {
        let actions = FakeShortcutActions::all_ok();
        let mut saved = false;

        let result = apply_shortcut_change("Cmd+Shift+V", "Cmd+Shift+Q", &actions, || {
            saved = true;
            Ok(())
        });

        assert!(result.is_ok(), "全部成功 → Ok,不带错误也不带状态");
        assert!(saved, "save 恰好被调用一次");
        assert_eq!(
            actions.calls(),
            vec!["unregister Cmd+Shift+V", "register Cmd+Shift+Q"],
            "成功路径只有注销旧 + 注册新,没有任何多余的回滚调用"
        );
    }

    #[test]
    fn apply_shortcut_change_status_carrier_returns_to_none_after_failure_then_success() {
        // 模拟命令层的写法:每次调用后把状态写进同一个载体(成功 → None,失败 → 编排算出的值)
        let carrier: Mutex<Option<String>> = Mutex::new(None);

        // 第一次:注册新值失败 + 回滚也失败 → 载体记下原因
        let failing =
            FakeShortcutActions::with_register_script(vec![Some("热键冲突"), Some("被占用")]);
        match apply_shortcut_change("Cmd+X", "Cmd+Y", &failing, || Ok(())) {
            Ok(()) => panic!("第一次应失败"),
            Err((_, status)) => {
                *carrier.lock().expect("测试辅助:写状态") = status;
            }
        }
        assert_eq!(
            carrier.lock().expect("测试辅助:读状态").as_deref(),
            Some("注册快捷键 Cmd+X 失败: 被占用"),
            "失败后状态记下回滚失败的原因"
        );

        // 第二次:同一载体上全部成功 → 状态归 None
        let ok = FakeShortcutActions::all_ok();
        match apply_shortcut_change("Cmd+X", "Cmd+Y", &ok, || Ok(())) {
            Ok(()) => *carrier.lock().expect("测试辅助:写状态") = None,
            Err((e, _)) => panic!("第二次应成功,却得到错误 {e:?}"),
        }
        assert!(
            carrier.lock().expect("测试辅助:读状态").is_none(),
            "先失败后成功 → 最终状态应是 None"
        );
    }
}

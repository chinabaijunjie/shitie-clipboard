// settings 命令的测试模块(settings.rs 原内嵌 tests 块搬出,纯搬运)。
// 经 settings.rs 末尾的 `#[path = "settings_tests.rs"] mod tests;` 挂载为 settings 的子模块,块内 `super` 指向 commands::settings。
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
    fn cleanup_after_update_raised_limit_without_excess_returns_empty_ids() {
        let conn = db_with_three_2mb_items();
        let old = make_settings("Cmd+Shift+V"); // 容量 0 = 不限
        let new = Settings {
            max_storage_mb: 7, // 7MB > 三条共 6MB:上限变了但没超限
            ..make_settings("Cmd+Shift+V")
        };

        let removed = cleanup_after_settings_update(&conn, &old, &new, Path::new(""))
            .expect("按新上限清理应成功");
        assert_eq!(
            removed,
            Some(vec![]),
            "上限变了但没超限 → Some(空列表):清理跑了但没删任何条目"
        );
        assert_eq!(remaining_titles(&conn), vec!["A", "B", "C"], "库里的三条都没少");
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

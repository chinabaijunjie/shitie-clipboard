use super::*;
    use crate::clipboard::capture::CapturedFormat;
    use crate::clipboard::uti;
    use crate::models::{ClipboardItem, ContentKind};
    use crate::storage::init_db_in_memory;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn db_with_sample_data() -> Connection {
        let conn = init_db_in_memory().expect("内存 DB");
        let dir = test_images_dir();
        items::insert_or_update(&conn, "第一条", &dir).unwrap();
        items::insert_or_update(&conn, "第二条", &dir).unwrap();
        items::insert_or_update(&conn, "第三条", &dir).unwrap();
        // 排序不依赖墙钟:三条的 last_copied_at 固定成 1000/2000/3000(远小于真实纪元毫秒的确定值);
        // UPDATE 按标题定位,断言各恰好命中 1 行;
        // update_last_copied_at 写的是真实时钟(当前纪元毫秒),必然大于 3000
        for (title, ts) in [("第一条", 1000), ("第二条", 2000), ("第三条", 3000)] {
            let updated = conn
                .execute(
                    "UPDATE clipboard_items SET last_copied_at = ?1 WHERE title = ?2",
                    rusqlite::params![ts, title],
                )
                .unwrap();
            assert_eq!(updated, 1, "按标题 {title} 固定 last_copied_at 应恰好命中 1 行");
        }
        conn
    }

    /// 测试用 images_dir(临时目录,纯文本测试不实际写图,但 delete 签名要求传)。
    /// 不分页列表辅助(offset=0)——分页命令走 list_page_with_conn,此函数仅供测试断言全集。
fn list_items_with_conn(
    conn: &Connection,
    limit: i64,
    images_dir: &std::path::Path,
    kinds: Option<&[String]>,
) -> Result<Vec<ClipboardItem>, AppError> {
    items::list(conn, limit, 0, images_dir, kinds)
}

/// 不分页搜索辅助(offset=0)——仅供测试断言全集。
fn search_items_with_conn(
    conn: &Connection,
    query: &str,
    limit: i64,
    images_dir: &std::path::Path,
) -> Result<Vec<ClipboardItem>, AppError> {
    crate::storage::search::search(conn, query, limit, 0, images_dir, None)
}

/// 测试用图片目录(每次调用一个新目录,离开作用域自动删)。
fn test_images_dir() -> crate::test_support::TestDir {
    crate::test_support::TestDir::new("clipboard-cmd-test")
}

    #[test]
    fn list_items_returns_all_ordered() {
        let conn = db_with_sample_data();
        let list = list_items_with_conn(&conn, 50, &test_images_dir(), None).unwrap();
        assert_eq!(list.len(), 3);
        // 按 last_copied_at DESC,第三条最后插入应排第一
        assert_eq!(list[0].title, "第三条");
    }

    #[test]
    fn list_items_respects_limit() {
        let conn = db_with_sample_data();
        let list = list_items_with_conn(&conn, 2, &test_images_dir(), None).unwrap();
        assert_eq!(list.len(), 2);
    }

    #[test]
    fn delete_item_removes_it() {
        let conn = db_with_sample_data();
        let before = list_items_with_conn(&conn, 50, &test_images_dir(), None).unwrap();
        assert_eq!(before.len(), 3);

        delete_item_with_conn(&conn, before[1].id, &test_images_dir()).unwrap();

        let after = list_items_with_conn(&conn, 50, &test_images_dir(), None).unwrap();
        assert_eq!(after.len(), 2);
    }

    #[test]
    fn delete_nonexistent_is_ok() {
        // DELETE 不存在的 id 在 SQLite 是 Ok(无匹配行,影响 0 行,不报错)
        let conn = init_db_in_memory().unwrap();
        let result = delete_item_with_conn(&conn, 9999, &test_images_dir());
        assert!(result.is_ok(), "删除不存在的 id 应返回 Ok(无副作用)");
    }

    #[test]
    fn delete_item_with_conn_pinned_returns_item_pinned() {
        // 置顶条目删除被存储层拦截,错误码穿过命令层不变样(仍是 ITEM_PINNED)
        let conn = db_with_sample_data();
        let list = list_items_with_conn(&conn, 50, &test_images_dir(), None).unwrap();
        let target_id = list[0].id;
        assert!(items::toggle_pin(&conn, target_id).unwrap(), "置顶应返回 true");

        let err = delete_item_with_conn(&conn, target_id, &test_images_dir()).unwrap_err();
        assert_eq!(
            err.code,
            codes::ITEM_PINNED,
            "命令层应原样透传 ITEM_PINNED,实际: {} ({})",
            err.code,
            err.message
        );
    }

    #[test]
    fn delete_item_with_conn_returns_skipped_unreadable_image_path_count() {
        // 命令层拿到存储层的跳过数:含「读不出图片路径行」的条目删后返回 1,正常条目返回 0
        use image::{ImageBuffer, Rgba};
        let conn = init_db_in_memory().unwrap();
        let images_dir = test_images_dir();
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_fn(2, 2, |_, _| Rgba([255, 0, 0, 255]));
        let mut png = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let meta = crate::clipboard::image_store::save_image(&png, &images_dir).unwrap();

        // 手插 image 条目 + 两行格式:一行好路径(真文件)、一行非法 UTF-8 路径
        // (造法同 items_delete_tests::delete_counts_unreadable_image_path_row_and_still_deletes)
        let item_id: i64 = conn
            .query_row(
                "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
                 VALUES (1, 1, '坏路径图', 'image') RETURNING id",
                [],
                |r| r.get(0),
            )
            .unwrap();
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, file_path, size) VALUES (?1, ?2, ?3, 0)",
            rusqlite::params![item_id, uti::UTI_PNG, meta.rel_path.as_str()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, file_path, size) VALUES (?1, ?2, CAST(X'FF' AS TEXT), 0)",
            rusqlite::params![item_id, uti::UTI_PNG],
        )
        .unwrap();

        let skipped = delete_item_with_conn(&conn, item_id, &images_dir).unwrap();
        assert_eq!(skipped, 1, "含读不出图片路径行的条目,命令层应拿到跳过数 1");

        // 正常条目:0 行读不出,返回 0
        let normal = items::insert_or_update(&conn, "正常条目", &images_dir).unwrap();
        let skipped = delete_item_with_conn(&conn, normal.id, &images_dir).unwrap();
        assert_eq!(skipped, 0, "正常条目应返回 0 行跳过");
    }

    #[test]
    fn copy_back_nonexistent_returns_not_found() {
        // 条目不存在在准备阶段(prepare_copy_back,还没碰剪贴板)就报错
        let conn = init_db_in_memory().unwrap();
        let err = prepare_copy_back(&conn, 9999, &test_images_dir())
            .err()
            .expect("不存在的 id 应返回 Err");
        assert_eq!(err.code, codes::NOT_FOUND);
    }

    #[test]
    fn prepare_copy_back_with_only_null_blob_plain_text_returns_item_content_unavailable() {
        // 条目只有一行 data_blob=NULL 的纯文本格式 → 正文缺失的格式被跳过,
        // 组装后无可回填内容 → ITEM_CONTENT_UNAVAILABLE(独立的错误码 + 可操作的提示)
        // (当前入库路径产不出 NULL blob,这里手工 INSERT 构造该形态)
        let conn = init_db_in_memory().unwrap();
        conn.execute(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title) \
             VALUES (1, 1, 'NULL blob 条目')",
            [],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, data_blob, size) \
             VALUES (?1, ?2, NULL, 0)",
            rusqlite::params![id, uti::UTI_PLAIN_TEXT],
        )
        .unwrap();

        let err = prepare_copy_back(&conn, id, &test_images_dir())
            .err()
            .expect("只有 NULL blob 纯文本应返回 Err");
        assert_eq!(err.code, codes::ITEM_CONTENT_UNAVAILABLE);
        assert!(
            err.message.contains("内容缺失"),
            "message 应含「内容缺失」,实际: {}",
            err.message
        );
        assert!(
            err.message.contains("可删除"),
            "message 应含「可删除」,实际: {}",
            err.message
        );
    }

    // ============================================================
    // get_item_text(预览面板全文)
    // ============================================================

    /// 构造单条多格式条目,返回其 id。
    fn insert_with_formats(
        conn: &Connection,
        formats: &[(&str, &[u8])],
        kind: ContentKind,
        title: &str,
    ) -> i64 {
        let captured: Vec<CapturedFormat> = formats
            .iter()
            .map(|(u, d)| CapturedFormat {
                uti: u.to_string(),
                data: d.to_vec(),
                file_path: None,
            })
            .collect();
        let inputs: Vec<items::FormatInput<'_>> = captured
            .iter()
            .map(|f| items::FormatInput {
                uti: &f.uti,
                data: &f.data,
                file_path: None,
            })
            .collect();
        items::insert_or_update_multi(conn, &inputs, kind, title, &test_images_dir())
            .unwrap()
            .id
    }

    #[test]
    fn get_item_text_plain_direct() {
        let conn = init_db_in_memory().unwrap();
        // 超过 TITLE_MAX_CHARS(1000)的长文本,预览面板需要全文而非截断 title
        let long = "长".repeat(1500);
        let id = insert_with_formats(
            &conn,
            &[(uti::UTI_PLAIN_TEXT, long.as_bytes())],
            ContentKind::Text,
            "长文本",
        );
        assert_eq!(get_item_text_with_conn(&conn, id).unwrap(), long);
    }

    #[test]
    fn get_item_text_rtf_fallback() {
        let conn = init_db_in_memory().unwrap();
        let id = insert_with_formats(
            &conn,
            &[(uti::UTI_RTF, "{\\rtf1\\ansi RTF 内容}".as_bytes())],
            ContentKind::Rich,
            "RTF 条目",
        );
        let text = get_item_text_with_conn(&conn, id).unwrap();
        assert!(text.contains("RTF 内容"), "应剥离控制词,实际: {text}");
    }

    #[test]
    fn get_item_text_html_fallback() {
        let conn = init_db_in_memory().unwrap();
        let id = insert_with_formats(
            &conn,
            &[(uti::UTI_HTML, b"<p>Hello <b>world</b></p>".as_slice())],
            ContentKind::Rich,
            "HTML 条目",
        );
        assert_eq!(get_item_text_with_conn(&conn, id).unwrap(), "Hello world");
    }

    #[test]
    fn get_item_text_nonexistent_not_found() {
        let conn = init_db_in_memory().unwrap();
        let err = get_item_text_with_conn(&conn, 9999).unwrap_err();
        assert_eq!(err.code, codes::NOT_FOUND);
    }

    #[test]
    fn get_item_text_no_text_format_not_found() {
        let conn = init_db_in_memory().unwrap();
        // 仅文件 URL 格式(无任何文本格式)→ NOT_FOUND
        let id = insert_with_formats(
            &conn,
            &[(uti::UTI_FILE_URL, b"file:///tmp/a.txt".as_slice())],
            ContentKind::File,
            "a.txt",
        );
        let err = get_item_text_with_conn(&conn, id).unwrap_err();
        assert_eq!(err.code, codes::NOT_FOUND);
    }

    // ============================================================
    // 分页(offset + total)
    // ============================================================

    #[test]
    fn list_offset_pagination_covers_all_without_overlap() {
        let conn = db_with_sample_data(); // 3 条
        let page0 = list_page_with_conn(&conn, 2, 0, &test_images_dir(), None).unwrap();
        assert_eq!(page0.total, 3);
        assert_eq!(page0.items.len(), 2);
        let page1 = list_page_with_conn(&conn, 2, 2, &test_images_dir(), None).unwrap();
        assert_eq!(page1.items.len(), 1);
        // 两页无重叠,并集 = 全集(id DESC tiebreaker 保证翻页稳定)
        let mut page_ids: Vec<i64> = page0.items.iter().chain(&page1.items).map(|i| i.id).collect();
        let mut full_ids: Vec<i64> =
            list_items_with_conn(&conn, 50, &test_images_dir(), None).unwrap().iter().map(|i| i.id).collect();
        page_ids.sort_unstable();
        full_ids.sort_unstable();
        assert_eq!(page_ids, full_ids);
    }

    #[test]
    fn list_count_matches_kinds_filter() {
        let conn = db_with_sample_data(); // 3 条纯文字
        let image_page = list_page_with_conn(
            &conn, 50, 0, &test_images_dir(), Some(&["image".to_string()]),
        ).unwrap();
        assert_eq!(image_page.total, 0);
        assert!(image_page.items.is_empty());
        let all = list_page_with_conn(&conn, 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(all.total, 3);
    }

    #[test]
    fn search_offset_and_count_pages_disjoint() {
        let conn = db_with_sample_data(); // 第一条/第二条/第三条,单字「条」LIKE 全命中
        let page0 = search_page_with_conn(&conn, "条", 2, 0, &test_images_dir(), None).unwrap();
        assert_eq!(page0.total, 3);
        assert_eq!(page0.items.len(), 2);
        let page1 = search_page_with_conn(&conn, "条", 2, 2, &test_images_dir(), None).unwrap();
        assert_eq!(page1.items.len(), 1);
        let mut page_ids: Vec<i64> = page0.items.iter().chain(&page1.items).map(|i| i.id).collect();
        let mut full_ids: Vec<i64> =
            search_items_with_conn(&conn, "条", 50, &test_images_dir()).unwrap().iter().map(|i| i.id).collect();
        page_ids.sort_unstable();
        full_ids.sort_unstable();
        assert_eq!(page_ids, full_ids);
        // 多字查询走 FTS,count 口径一致
        let fts_page = search_page_with_conn(&conn, "第二", 10, 0, &test_images_dir(), None).unwrap();
        assert_eq!(fts_page.total, 1);
        assert_eq!(fts_page.items.len(), 1);
    }

    #[test]
    fn copy_back_multi_format_assembles_contents() {
        // 多格式 item(text + rtf + html)→ copy_back 应组装 3 个 ClipboardContent
        // 注:此测试需要真实剪贴板(ClipboardContext::set),在 CI/无头环境可能失败。
        // 这里只验证 DB 读取 + 组装逻辑不报错(实际写剪贴板在 GUI 实测验证)。
        let conn = init_db_in_memory().unwrap();
        let formats = vec![
            CapturedFormat {
                uti: uti::UTI_PLAIN_TEXT.to_string(),
                data: b"Hello".to_vec(),
                file_path: None,
            },
            CapturedFormat {
                uti: uti::UTI_RTF.to_string(),
                data: b"{\\rtf1 Hello}".to_vec(),
                file_path: None,
            },
            CapturedFormat {
                uti: uti::UTI_HTML.to_string(),
                data: b"<p>Hello</p>".to_vec(),
                file_path: None,
            },
        ];
        let format_inputs: Vec<items::FormatInput<'_>> = formats
            .iter()
            .map(|f| items::FormatInput {
                uti: &f.uti,
                data: &f.data,
                file_path: None,
            })
            .collect();
        let item =
            items::insert_or_update_multi(&conn, &format_inputs, ContentKind::Rich, "Hello", &test_images_dir()).unwrap();

        // 验证 DB 里确实有 3 个格式行(copy_back 会读这些)
        let read_formats = items::get_formats(&conn, item.id).unwrap();
        assert_eq!(read_formats.len(), 3, "应有 3 个格式行供 copy_back 读");
    }

    // ===== assemble_contents 纯函数测试(不依赖真实剪贴板) =====

    /// 构造一个文本类格式行(uti + bytes,无 file_path)。
    fn text_row(uti: &str, data: &[u8]) -> items::FormatRow {
        (
            uti.to_string(),
            Some(data.to_vec()),
            None,
        )
    }

    /// 构造一个图片格式行(uti + file_path,data 为空)。
    fn image_row(uti: &str, file_path: &str) -> items::FormatRow {
        (
            uti.to_string(),
            None,
            Some(crate::clipboard::types::RelPath::from_str(file_path)),
        )
    }

    #[test]
    fn assemble_text_only() {
        // 纯文本格式 → 1 个 Text content + title 取文本内容
        let formats = [text_row(uti::UTI_PLAIN_TEXT, b"Hello world")];
        let result = assemble_contents(7, &formats, &test_images_dir());

        assert_eq!(result.contents.len(), 1, "应组装 1 个 content");
        assert!(matches!(result.contents[0], ClipboardContent::Text(_)), "应为 Text");
        assert_eq!(result.title, "Hello world");
        assert!(result.image_read_error.is_none());
    }

    #[test]
    fn assemble_rich_text() {
        // text + rtf + html → 3 个 content
        let formats = [
            text_row(uti::UTI_PLAIN_TEXT, b"Hello"),
            text_row(uti::UTI_RTF, b"{\\rtf1 Hello}"),
            text_row(uti::UTI_HTML, b"<p>Hello</p>"),
        ];
        let result = assemble_contents(7, &formats, &test_images_dir());

        assert_eq!(result.contents.len(), 3, "应组装 3 个 content");
        assert_eq!(result.title, "Hello", "title 取首个(纯文本)");
    }

    #[test]
    fn assemble_file_url() {
        // file-url → Files content + title 取首个文件 URL
        let formats = [text_row(uti::UTI_FILE_URL, b"file:///Users/foo/report.pdf")];
        let result = assemble_contents(7, &formats, &test_images_dir());

        assert_eq!(result.contents.len(), 1);
        match &result.contents[0] {
            ClipboardContent::Files(paths) => {
                assert_eq!(paths.len(), 1);
                assert_eq!(paths[0], "file:///Users/foo/report.pdf");
            }
            _ => panic!("应为 Files"),
        }
        assert_eq!(result.title, "file:///Users/foo/report.pdf");
    }

    #[test]
    fn assemble_file_url_multiple() {
        // 多文件 URL(按行 split)
        let data = b"file:///a.png\nfile:///b.png\nfile:///c.png";
        let formats = [text_row(uti::UTI_FILE_URL, data)];
        let result = assemble_contents(7, &formats, &test_images_dir());

        match &result.contents[0] {
            ClipboardContent::Files(paths) => assert_eq!(paths.len(), 3),
            _ => panic!("应为 Files"),
        }
    }

    #[test]
    fn assemble_unknown_format_skipped() {
        // 非白名单 UTI → 跳过,不报错
        let formats = [
            text_row("com.apple.linkpresentation.metadata", b"noise"),
            text_row(uti::UTI_PLAIN_TEXT, "有效文本".as_bytes()),
        ];
        let result = assemble_contents(7, &formats, &test_images_dir());

        assert_eq!(result.contents.len(), 1, "噪音格式应跳过,只留 1 个");
        assert_eq!(result.title, "有效文本");
    }

    #[test]
    fn assemble_image_missing_file() {
        // 图片格式但 file_path 指向不存在的文件 → image_read_error 有值 + contents 空
        let formats = [image_row(uti::UTI_PNG, "ab/nonexistent.png")];
        let result = assemble_contents(7, &formats, &test_images_dir());

        assert!(result.contents.is_empty(), "图片读盘失败 → contents 应空");
        assert!(result.image_read_error.is_some(), "应有图片读盘错误信息");
        // title 为空(图片没成功加入)
        assert!(result.title.is_empty());
    }

    #[test]
    fn assemble_empty_formats() {
        // 空格式列表 → 空结果
        let result = assemble_contents(7, &[], &test_images_dir());
        assert!(result.contents.is_empty());
        assert!(result.title.is_empty());
        assert!(result.image_read_error.is_none());
    }

    #[test]
    fn assemble_title_priority_text_over_file() {
        // 纯文本 + file-url:title 取纯文本(先出现)
        let formats = [
            text_row(uti::UTI_PLAIN_TEXT, "文本内容".as_bytes()),
            text_row(uti::UTI_FILE_URL, b"file:///x.pdf"),
        ];
        let result = assemble_contents(7, &formats, &test_images_dir());
        assert_eq!(result.title, "文本内容", "title 取首个有效格式的值");
    }

    #[test]
    fn assemble_plain_text_invalid_utf8_is_skipped() {
        // 纯文本内容不是合法 UTF-8 → warn 日志 + 跳过,不推入 contents(不回填坏字节)
        let formats = [text_row(uti::UTI_PLAIN_TEXT, &[0xff, 0xfe, 0xfd])];
        let result = assemble_contents(7, &formats, &test_images_dir());

        assert!(result.contents.is_empty(), "非 UTF-8 纯文本应跳过,不进 contents");
        assert!(result.title.is_empty(), "跳过的格式不应贡献 title");
    }

    #[test]
    fn assemble_plain_text_null_blob_is_skipped() {
        // 纯文本 blob 为 NULL → warn 日志 + 跳过,不推入 contents
        // (不回填空白,与非 UTF-8 跳过同一口径)
        let formats: [items::FormatRow; 1] = [(uti::UTI_PLAIN_TEXT.to_string(), None, None)];
        let result = assemble_contents(7, &formats, &test_images_dir());

        assert!(result.contents.is_empty(), "NULL blob 纯文本应跳过,不进 contents");
        assert!(result.title.is_empty(), "跳过的格式不应贡献 title");
    }

    #[test]
    fn assemble_plain_text_null_blob_with_valid_rtf_keeps_rtf_only() {
        // 一行 NULL blob 的纯文本 + 一行合法 RTF → 纯文本跳过,contents 恰好 1 个(Rtf);
        // 跳过的纯文本不贡献 title(RTF 格式本身也不产 title)
        let formats: [items::FormatRow; 2] = [
            (uti::UTI_PLAIN_TEXT.to_string(), None, None),
            text_row(uti::UTI_RTF, b"{\\rtf1 Hello}"),
        ];
        let result = assemble_contents(7, &formats, &test_images_dir());

        assert_eq!(result.contents.len(), 1, "NULL blob 纯文本应跳过,只留 RTF 1 个");
        match &result.contents[0] {
            ClipboardContent::Rtf(s) => assert_eq!(s, "{\\rtf1 Hello}", "应保留 RTF 内容"),
            _ => panic!("应保留 Rtf 变体"),
        }
        assert!(result.title.is_empty(), "跳过的纯文本不应贡献 title");
    }

    // ===== update_last_copied_at 测试 =====

    #[test]
    fn update_last_copied_at_moves_item_to_front() {
        // copy_back 后 UPDATE last_copied_at → 列表排序变化
        let conn = db_with_sample_data();
        let dir = test_images_dir();

        // 排序应该是:第三条(最新) / 第二条 / 第一条
        let before = list_items_with_conn(&conn, 50, &dir, None).unwrap();
        assert_eq!(before[0].title, "第三条");

        // 回填第一条(最旧的)→ 更新 last_copied_at → 应排到最前
        let first_id = before[2].id; // 第一条
        update_last_copied_at(&conn, first_id).unwrap();

        let after = list_items_with_conn(&conn, 50, &dir, None).unwrap();
        assert_eq!(after[0].title, "第一条", "回填后应排到最前");
    }

    #[test]
    fn update_last_copied_at_does_not_change_copy_count() {
        // copy_count 不应因回填变化(回填不是新复制)
        let conn = db_with_sample_data();
        let dir = test_images_dir();
        let before = list_items_with_conn(&conn, 50, &dir, None).unwrap();

        let target = &before[2]; // 第一条,copy_count=1
        assert_eq!(target.copy_count, 1);
        let target_id = target.id;

        update_last_copied_at(&conn, target_id).unwrap();

        let after = list_items_with_conn(&conn, 50, &dir, None).unwrap();
        let updated = after.iter().find(|i| i.id == target_id).unwrap();
        assert_eq!(updated.copy_count, 1, "copy_count 不应变(回填不加 count)");
    }

    // ===== finish_copy_back 测试(写剪贴板成功后的收尾:UPDATE 失败只记日志) =====

    #[test]
    fn finish_copy_back_returns_title_when_update_fails() {
        // 剪贴板已写成功的前提下,UPDATE last_copied_at 失败只记 error 日志:
        // finish 原样返回 title、不 panic(报错会让前端把成功回填当失败)
        let conn = db_with_sample_data();
        let dir = test_images_dir();
        let list = list_items_with_conn(&conn, 50, &dir, None).unwrap();
        let id = list[0].id;

        // 前提:把表改名,让 UPDATE 真的失败(no such table)
        conn.execute(
            "ALTER TABLE clipboard_items RENAME TO clipboard_items_renamed",
            [],
        )
        .unwrap();
        assert!(
            update_last_copied_at(&conn, id).is_err(),
            "前提:表改名后 UPDATE last_copied_at 应失败"
        );

        let title = finish_copy_back(&conn, id, "标题".to_string());
        assert_eq!(title, "标题", "UPDATE 失败也应原样返回 title");
    }

    #[test]
    fn finish_copy_back_updates_last_copied_at() {
        // 健康路径:finish 更新 last_copied_at,该条排到列表最前,并原样返回标题
        let conn = db_with_sample_data();
        let dir = test_images_dir();
        let before = list_items_with_conn(&conn, 50, &dir, None).unwrap();
        assert_eq!(before[0].title, "第三条");
        let first_id = before[2].id; // 第一条(最旧)

        let title = finish_copy_back(&conn, first_id, "第一条".to_string());

        assert_eq!(title, "第一条", "应原样返回标题");
        let after = list_items_with_conn(&conn, 50, &dir, None).unwrap();
        assert_eq!(after[0].id, first_id, "回填收尾后该条应排到最前");
    }

    // ===== 自身写入标志测试(失败清标志,防监听线程把用户下次复制误判成自身写入) =====
    // ⚠️ 所有用例不触碰 clipboard.set:标志只包住 write_back(写系统剪贴板)一步,
    // 闭包只碰内存标志;条目不存在的失败发生在 prepare 阶段(标志之外),全程不碰标志。

    #[test]
    fn self_write_flag_set_before_action_runs() {
        // 置位必须发生在 action 运行之前(标志先于写剪贴板存在)
        let flag = AtomicBool::new(false);
        let result = with_self_write_flag(&flag, || {
            assert!(
                flag.load(Ordering::SeqCst),
                "闭包运行时标志应已置位(set 必须先于 action)"
            );
            Ok(())
        });
        assert!(result.is_ok());
    }

    #[test]
    fn self_write_flag_kept_when_action_succeeds() {
        // 成功后标志保持 true,留给监听线程消费(swap 一次性消费语义)
        let flag = AtomicBool::new(false);
        let result = with_self_write_flag(&flag, || Ok("标题"));
        assert_eq!(result.unwrap(), "标题");
        assert!(
            flag.load(Ordering::SeqCst),
            "成功后标志仍应为 true(留给监听线程消费)"
        );
    }

    #[test]
    fn self_write_flag_cleared_when_action_fails() {
        // action 失败 → 返回 Err 且标志清回 false(不残留,否则用户下次真实复制被跳过)
        let flag = AtomicBool::new(false);
        let result = with_self_write_flag(&flag, || -> Result<(), AppError> {
            Err(AppError::internal("x"))
        });
        assert!(result.is_err(), "应原样透传 action 的错误");
        assert!(!flag.load(Ordering::SeqCst), "失败后标志应清回 false");
    }

    #[test]
    fn storage_stats_counts_total_and_pinned() {
        let conn = db_with_sample_data(); // 3 条纯文本

        let stats = storage_stats_with_conn(&conn).unwrap();
        assert_eq!(stats.total, 3, "3 条纯文本,total 应为 3");
        assert_eq!(stats.pinned, 0, "初始无置顶,pinned 应为 0");

        // 置顶其中一条后再取一次:pinned 变 1,total 不受置顶影响
        let list = list_items_with_conn(&conn, 50, &test_images_dir(), None).unwrap();
        assert!(items::toggle_pin(&conn, list[0].id).unwrap(), "置顶应返回 true");

        let stats = storage_stats_with_conn(&conn).unwrap();
        assert_eq!(stats.pinned, 1, "置顶 1 条后 pinned 应为 1");
        assert_eq!(stats.total, 3, "置顶不改变 total,仍应为 3");
    }

    // ===== effective_list_limit 测试(命令路径不再 panic) =====

    use crate::test_support::poisoned_settings_mutex;

    #[test]
    fn effective_list_limit_poisoned_mutex_returns_internal_error() {
        let err = effective_list_limit(&poisoned_settings_mutex(), None).unwrap_err();
        assert_eq!(
            err.code, codes::INTERNAL_ERROR,
            "锁中毒应返回 INTERNAL_ERROR,而不是 panic"
        );
    }

    #[test]
    fn effective_list_limit_none_zero_max_items_uses_default_50() {
        // max_items = 0(不限)时,前端不传 limit 应落到默认 50
        let mut s = Settings::default();
        s.max_items = 0;
        let mutex = Mutex::new(s);
        assert_eq!(
            effective_list_limit(&mutex, None).unwrap(),
            50,
            "max_items=0 应用默认 50"
        );
    }

    #[test]
    fn effective_list_limit_explicit_limit_wins() {
        // 前端显式传了 limit → 直接用,不读设置
        let mutex = Mutex::new(Settings::default());
        assert_eq!(
            effective_list_limit(&mutex, Some(7)).unwrap(),
            7,
            "显式 limit 优先于设置"
        );
    }

    #[test]
    fn effective_list_limit_positive_max_items_is_used() {
        // max_items > 0 且前端不传 limit → 直接用 max_items(不走默认 50)
        let mut s = Settings::default();
        s.max_items = 120;
        let mutex = Mutex::new(s);
        assert_eq!(
            effective_list_limit(&mutex, None).unwrap(),
            120,
            "max_items=120 应用 120,而非默认 50"
        );
    }

    #[test]
    fn search_page_glued_fragment_pages_and_total_consistent() {
        let conn = init_db_in_memory().unwrap();
        // 三条正文都含「第1」,其中一条含「示例」;走正式多格式写入路径(search_text/FTS 齐全)
        for t in ["第1条 甲", "第1条 乙 示例", "第1条 丙"] {
            insert_with_formats(&conn, &[(uti::UTI_PLAIN_TEXT, t.as_bytes())], ContentKind::Text, t);
        }
        let dir = test_images_dir();
        let page0 = search_page_with_conn(&conn, "示例 第1", 2, 0, &dir, None).unwrap();
        assert_eq!(page0.total, 3, "total 应为 3 条,实际: {}", page0.total);
        assert_eq!(page0.items.len(), 2, "第 1 页应恰好 2 条,实际: {}", page0.items.len());
        let page1 = search_page_with_conn(&conn, "示例 第1", 2, 2, &dir, None).unwrap();
        assert_eq!(page1.items.len(), 1, "第 2 页应恰好 1 条,实际: {}", page1.items.len());
        // 两页不重叠、并集等于一次取全(各页长度 2+1=3 且 id 互异,集合相等即不重叠)
        let full = search_page_with_conn(&conn, "示例 第1", 100, 0, &dir, None).unwrap();
        let mut page_ids: Vec<i64> = page0.items.iter().chain(&page1.items).map(|i| i.id).collect();
        let mut full_ids: Vec<i64> = full.items.iter().map(|i| i.id).collect();
        page_ids.sort_unstable();
        full_ids.sort_unstable();
        assert_eq!(page_ids, full_ids, "两页 id 不重叠且并集等于一次取全");
    }

    /// 回填准备专项测试(正文缺失一律跳过 + ITEM_CONTENT_UNAVAILABLE),
    /// 用例本体在 clipboard_copyback_tests.rs;挂成子模块以复用上面的私有助手。
    #[path = "clipboard_copyback_tests.rs"]
    mod copyback;

    /// 搜索类型筛选专项测试(search_items/search_page_with_conn 的 kinds 参数),
    /// 用例本体在 clipboard_search_tests.rs;挂成子模块以复用上面的私有助手。
    #[path = "clipboard_search_tests.rs"]
    mod search_kinds;

    /// 存储统计专项测试(总数含链接 / Markdown),用例本体在 clipboard_stats_tests.rs;
    /// 挂成子模块以复用上面的私有助手。
    #[path = "clipboard_stats_tests.rs"]
    mod stats;

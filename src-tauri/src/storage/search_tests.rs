//! 搜索模块测试 — 代码与测试放在同一个文件会超过单文件 800 行上限,测试外挂(挂载点在 search.rs 末尾)。
//!
//! 覆盖:bigram 切分与 FTS 查询构造、search 路由(拼音直搜合并 / 单字 LIKE / 混排词原文兜底 / 整词 FTS)、类型筛选与分页一致性。

    use super::*;
    use rusqlite::params;
    use crate::storage::init_db_in_memory;
    use crate::storage::items;

    /// 测试用图片目录(搜索测试不实际写图,只是 fill_image_fields 的签名要求传;每次调用一个新目录,离开作用域自动删)。
    fn test_images_dir() -> crate::test_support::TestDir {
        crate::test_support::TestDir::new("clipboard-search-test")
    }

    /// 准备带 search_text + FTS 的测试 DB,并插入若干条目。
    fn setup_with_data() -> Connection {
        let conn = init_db_in_memory().expect("init 失败");

        // 直接插 items(带 search_text)+ 触发器自动索引 FTS
        let insert = |conn: &Connection, text: &str, ts: i64| {
            let st = bigram_cjk(text);
            conn.execute(
                "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, search_text) \
                 VALUES (?1, ?2, ?3, ?4)",
                params![ts, ts, text, &st],
            )
            .unwrap();
        };
        insert(&conn, "你好世界", 1000);
        insert(&conn, "今天天气不错", 2000);
        insert(&conn, "hello world", 3000);
        insert(&conn, "rust async await", 4000);
        insert(&conn, "https://github.com/tauri", 5000);
        insert(&conn, "function add(a, b) {}", 6000);
        conn
    }

    #[test]
    fn bigram_cjk_pure_chinese() {
        assert_eq!(bigram_cjk("你好世界"), " 你好 好世 世界 ");
    }

    #[test]
    fn bigram_cjk_single_char_kept() {
        assert_eq!(bigram_cjk("你"), "你");
    }

    #[test]
    fn bigram_cjk_mixed() {
        assert_eq!(bigram_cjk("hello 世界"), "hello  世界 ");
    }

    #[test]
    fn bigram_cjk_pure_ascii_unchanged() {
        assert_eq!(bigram_cjk("fn main() {}"), "fn main() {}");
    }

    #[test]
    fn to_fts_query_chinese_bigram() {
        assert_eq!(to_fts_query("你好世").unwrap(), "\"你好\" OR \"好世\"");
    }

    #[test]
    fn to_fts_query_english() {
        assert_eq!(to_fts_query("rust async").unwrap(), "\"rust\" OR \"async\"");
    }

    #[test]
    fn to_fts_query_empty_returns_none() {
        assert!(to_fts_query("").is_none());
        assert!(to_fts_query("   ").is_none());
    }

    #[test]
    fn to_fts_query_escapes_double_quote() {
        // 含双引号的 token 需转义为 "",否则拼成非法 MATCH 表达式触发 FTS5 语法错误
        assert_eq!(to_fts_query("a\"b").unwrap(), "\"a\"\"b\"");
    }

    #[test]
    fn is_single_char_query_detects() {
        assert!(is_single_char_query("你"));
        assert!(is_single_char_query("a"));
        assert!(!is_single_char_query("你好"));
        assert!(!is_single_char_query(""));
    }

    #[test]
    fn search_empty_query_returns_empty() {
        let conn = setup_with_data();
        let r = search(&conn, "", 50, 0, &test_images_dir(), None).unwrap();
        assert!(r.is_empty());
    }

    #[test]
    fn search_chinese_bigram_recall() {
        let conn = setup_with_data();
        // 搜「你好」→ 命中「你好世界」
        let r = search(&conn, "你好", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].title, "你好世界");
    }

    #[test]
    fn search_chinese_partial_recall() {
        let conn = setup_with_data();
        // 搜「你好世」→ MATCH "你好" OR "好世" → 命中「你好世界」
        let r = search(&conn, "你好世", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].title, "你好世界");
    }

    #[test]
    fn search_english_token() {
        let conn = setup_with_data();
        let r = search(&conn, "async", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].title, "rust async await");
    }

    #[test]
    fn search_code_url() {
        let conn = setup_with_data();
        let r = search(&conn, "github", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1);
        assert!(r[0].title.contains("github"));
    }

    #[test]
    fn search_single_char_like_fallback() {
        let conn = setup_with_data();
        // 搜「你」(单字)→ LIKE 兜底,命中含「你」的
        let r = search(&conn, "你", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].title, "你好世界");
    }

    #[test]
    fn search_bm25_ranking() {
        // 词频高的排前
        let conn = init_db_in_memory().expect("init 失败");
        crate::storage::migration::migrate(&conn, Path::new("")).expect("migrate 失败");
        let st = bigram_cjk("rust rust rust");
        conn.execute(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, search_text) VALUES (1,1,'rust x3', ?1)",
            params![&st],
        )
        .unwrap();
        let st = bigram_cjk("rust once");
        conn.execute(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, search_text) VALUES (2,2,'rust x1', ?1)",
            params![&st],
        )
        .unwrap();

        let r = search(&conn, "rust", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r[0].title, "rust x3", "词频高的应排前(BM25)");
        assert_eq!(r[1].title, "rust x1");
    }

    // ============================================================
    // 拼音直搜(纯 ASCII 查询三路 LIKE + FTS 合并)
    // ============================================================

    /// 构造带拼音列的数据:中文条目(可以)+ 英文条目(hello)
    fn setup_pinyin_data() -> Connection {
        let conn = init_db_in_memory().expect("init 失败");
        let dir = test_images_dir();
        // 走正式 insert 路径(拼音列由 compute_pinyin 计算)
        items::insert_or_update(&conn, "可以复制", &dir).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(10));
        items::insert_or_update(&conn, "hello world", &dir).unwrap();
        conn
    }

    #[test]
    fn pinyin_search_full_pinyin() {
        let conn = setup_pinyin_data();
        let r = search(&conn, "keyi", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1, "全拼 keyi 应命中「可以复制」");
        assert_eq!(r[0].title, "可以复制");
    }

    #[test]
    fn pinyin_search_initials() {
        let conn = setup_pinyin_data();
        let r = search(&conn, "ky", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1, "首母 ky 应命中「可以复制」");
        assert_eq!(r[0].title, "可以复制");
    }

    #[test]
    fn pinyin_search_case_insensitive() {
        let conn = setup_pinyin_data();
        let r = search(&conn, "KEYI", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1, "LIKE 大小写不敏感,KEYI 应命中");
    }

    #[test]
    fn pinyin_search_english_content_not_regressed() {
        let conn = setup_pinyin_data();
        let r = search(&conn, "hello", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1, "英文内容搜索不回归");
        assert_eq!(r[0].title, "hello world");
    }

    #[test]
    fn pinyin_search_count_matches_results() {
        let conn = setup_pinyin_data();
        let r = search(&conn, "keyi", 50, 0, &test_images_dir(), None).unwrap();
        let total = count(&conn, "keyi", None).unwrap();
        assert_eq!(total, 1);
        assert_eq!(r.len() as i64, total);
    }

    #[test]
    fn pinyin_search_no_match_empty() {
        let conn = setup_pinyin_data();
        let r = search(&conn, "zzzz", 50, 0, &test_images_dir(), None).unwrap();
        assert!(r.is_empty());
        assert_eq!(count(&conn, "zzzz", None).unwrap(), 0);
    }

    // ============================================================
    // 搜索 + 类型筛选(kinds)——与列表 list/count 同一个 kind_where 口径
    // ============================================================

    /// 构造四条不同类型的条目(直接 INSERT,类型/子类型精确控制;FTS 由触发器自动索引):
    /// 1. 报告文字    text / NULL      ts=1000  pinyin_full="baogao wenzi"
    /// 2. 报告图片    image / NULL     ts=2000  pinyin_full="baogao tupian"
    /// 3. 报告链接    text / link      ts=3000  pinyin_full="baogao lianjie"
    /// 4. hello world text / NULL      ts=4000(拼音列留空,不影响断言)
    fn setup_kind_data() -> Connection {
        let conn = init_db_in_memory().expect("init 失败");
        let rows: [(&str, &str, Option<&str>, &str, &str); 4] = [
            ("报告文字", "text", None, "baogao wenzi", "bgwz"),
            ("报告图片", "image", None, "baogao tupian", "bgtp"),
            ("报告链接", "text", Some("link"), "baogao lianjie", "bglj"),
            ("hello world", "text", None, "", ""),
        ];
        for (i, (title, kind, subtype, py_full, py_init)) in rows.iter().enumerate() {
            let st = bigram_cjk(title);
            let ts = ((i as i64) + 1) * 1000;
            conn.execute(
                "INSERT INTO clipboard_items \
                 (first_copied_at, last_copied_at, title, search_text, content_kind, content_subtype, pinyin_full, pinyin_initials) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![ts, ts, title, &st, kind, subtype, py_full, py_init],
            )
            .unwrap();
        }
        conn
    }

    #[test]
    fn search_fts_with_kind_filter_image_only() {
        let conn = setup_kind_data();
        let kinds = Some(&["image".to_string()][..]);
        // 「报告」多字 → FTS 路径;image 筛选 → 只剩「报告图片」
        let r = search(&conn, "报告", 50, 0, &test_images_dir(), kinds).unwrap();
        assert_eq!(r.len(), 1, "FTS + image 筛选应只命中 1 条,实际: {}", r.len());
        assert_eq!(r[0].title, "报告图片");
        // 计数与结果一致(同一 kinds 口径)
        assert_eq!(count(&conn, "报告", kinds).unwrap(), r.len() as i64);
        assert_eq!(count(&conn, "报告", kinds).unwrap(), 1);
    }

    #[test]
    fn search_fts_with_kind_filter_text_excludes_subtype() {
        let conn = setup_kind_data();
        let kinds = Some(&["text".to_string()][..]);
        // 普通值筛选要求子类型为 NULL:「报告链接」(link)不算普通文字(既有口径)
        let r = search(&conn, "报告", 50, 0, &test_images_dir(), kinds).unwrap();
        assert_eq!(r.len(), 1, "FTS + text 筛选应排除 link 子类型,只命中 1 条");
        assert_eq!(r[0].title, "报告文字");
        assert_eq!(count(&conn, "报告", kinds).unwrap(), r.len() as i64);
    }

    #[test]
    fn search_fts_with_subtype_filter_link_only() {
        let conn = setup_kind_data();
        let kinds = Some(&["subtype:link".to_string()][..]);
        let r = search(&conn, "报告", 50, 0, &test_images_dir(), kinds).unwrap();
        assert_eq!(r.len(), 1, "FTS + subtype:link 筛选应只命中 1 条");
        assert_eq!(r[0].title, "报告链接");
        assert_eq!(count(&conn, "报告", kinds).unwrap(), 1);
    }

    #[test]
    fn search_like_with_kind_filter() {
        let conn = setup_kind_data();
        let kinds = Some(&["image".to_string()][..]);
        // 单字「报」→ LIKE 兜底路径 + image 筛选
        let r = search(&conn, "报", 50, 0, &test_images_dir(), kinds).unwrap();
        assert_eq!(r.len(), 1, "LIKE + image 筛选应只命中 1 条,实际: {}", r.len());
        assert_eq!(r[0].title, "报告图片");
        assert_eq!(count(&conn, "报", kinds).unwrap(), r.len() as i64);
        assert_eq!(count(&conn, "报", kinds).unwrap(), 1);
    }

    #[test]
    fn search_pinyin_with_kind_filter() {
        let conn = setup_kind_data();
        let kinds = Some(&["image".to_string()][..]);
        // 纯 ASCII「baogao」→ 拼音直搜合并路径 + image 筛选
        let r = search(&conn, "baogao", 50, 0, &test_images_dir(), kinds).unwrap();
        assert_eq!(r.len(), 1, "拼音 + image 筛选应只命中 1 条,实际: {}", r.len());
        assert_eq!(r[0].title, "报告图片");
        assert_eq!(count(&conn, "baogao", kinds).unwrap(), r.len() as i64);
        assert_eq!(count(&conn, "baogao", kinds).unwrap(), 1);
        // 不带筛选时同一查询命中 3 条(三份「报告」)——证明筛选确实生效
        let unfiltered = search(&conn, "baogao", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(unfiltered.len(), 3, "不带筛选应命中 3 条,实际: {}", unfiltered.len());
        assert_eq!(count(&conn, "baogao", None).unwrap(), 3);
    }

    #[test]
    fn search_pinyin_with_filter_pagination_covers_all_without_overlap() {
        let conn = setup_kind_data();
        let kinds = Some(&["subtype:link".to_string(), "image".to_string()][..]);
        // 筛选后命中 2 条(报告链接 + 报告图片),按 limit 1 翻两页
        let page0 = search(&conn, "baogao", 1, 0, &test_images_dir(), kinds).unwrap();
        let page1 = search(&conn, "baogao", 1, 1, &test_images_dir(), kinds).unwrap();
        assert_eq!(page0.len(), 1, "第 1 页应恰好 1 条");
        assert_eq!(page1.len(), 1, "第 2 页应恰好 1 条");
        assert_ne!(page0[0].id, page1[0].id, "两页 id 不应重复");
        // 一次拿全(limit 50)应恰好 2 条,且与两页并集一致
        let full = search(&conn, "baogao", 50, 0, &test_images_dir(), kinds).unwrap();
        assert_eq!(full.len(), 2, "limit 50 应一次拿全 2 条");
        let mut page_ids: Vec<i64> = page0.iter().chain(&page1).map(|i| i.id).collect();
        let mut full_ids: Vec<i64> = full.iter().map(|i| i.id).collect();
        page_ids.sort_unstable();
        full_ids.sort_unstable();
        assert_eq!(page_ids, full_ids, "两页并起来应等于一次拿全的 id 集合");
        assert_eq!(count(&conn, "baogao", kinds).unwrap(), 2);
    }

    // ============================================================
    // 混排词判据 glued_query_words(汉字紧挨字母数字的片段)
    // ============================================================

    #[test]
    fn glued_query_words_non_mixed_words_return_empty() {
        // 纯汉字 / 纯字母数字 / 字母数字带标点:词内没有汉字与非汉字字母数字并存
        assert!(glued_query_words("报表").is_empty());
        assert!(glued_query_words("walk").is_empty());
        assert!(glued_query_words("walk-link").is_empty());
        assert!(glued_query_words("100").is_empty());
        assert!(glued_query_words("rust async").is_empty());
    }

    #[test]
    fn glued_query_words_detects_mixed_and_keeps_order() {
        assert_eq!(glued_query_words("第1"), vec!["第1"]);
        assert_eq!(glued_query_words("报表 第1"), vec!["第1"]);
        assert_eq!(glued_query_words("第1 abc 15条"), vec!["第1", "15条"]);
    }

    #[test]
    fn glued_query_words_fullwidth_digit_and_inner_punct_count() {
        // 全角数字属字母数字;词中间的标点不影响「混排」判定
        assert_eq!(glued_query_words("第１"), vec!["第１"]);
        assert_eq!(glued_query_words("第.1"), vec!["第.1"]);
    }

    #[test]
    fn glued_query_words_surrounding_whitespace_ignored() {
        assert_eq!(glued_query_words("  第1  "), vec!["第1"]);
    }

    // ============================================================
    // 混排词查询(汉字紧挨字母数字):整词 FTS + 按原文 LIKE 兜底合并
    // ============================================================

    /// 构造混排词基础数据(走正式写入路径,search_text 与 FTS 索引按正文生成),
    /// 返回 (db, 「第15条」id, 「第1条」id, 「第二条」id)。
    fn setup_glued_data() -> (Connection, i64, i64, i64) {
        let conn = init_db_in_memory().expect("init 失败");
        let dir = test_images_dir();
        let id15 = items::insert_or_update(&conn, "[走查] 第15条 示例", &dir).unwrap().id;
        let id1 = items::insert_or_update(&conn, "[走查] 第1条 示例", &dir).unwrap().id;
        let id2 = items::insert_or_update(&conn, "[走查] 第二条 示例", &dir).unwrap().id;
        (conn, id15, id1, id2)
    }

    /// 在既有连接上追加「甲 / 乙 / 丙」三条:A 只被原文兜底命中、B 只被整词 FTS 命中、
    /// C 两边都命中。返回 (A id, B id, C id)。
    fn insert_merge_fixture(conn: &Connection) -> (i64, i64, i64) {
        let dir = test_images_dir();
        let a = items::insert_or_update(conn, "[走查] 第1条 甲", &dir).unwrap().id;
        let b = items::insert_or_update(conn, "[走查] 示例文字 乙", &dir).unwrap().id;
        let c = items::insert_or_update(conn, "[走查] 第1条 示例 丙", &dir).unwrap().id;
        (a, b, c)
    }

    /// 构造合并去重数据:A 只被原文兜底命中、B 只被整词 FTS 命中、C 两边都命中。
    /// 返回 (db, A id, B id, C id)。
    fn setup_glued_merge_data() -> (Connection, i64, i64, i64) {
        let conn = init_db_in_memory().expect("init 失败");
        let (a, b, c) = insert_merge_fixture(&conn);
        (conn, a, b, c)
    }

    #[test]
    fn search_glued_fragment_after_cjk_found() {
        let (conn, id15, id1, _) = setup_glued_data();
        // 「第1」既非单字也非纯 ASCII,混排词兜底应命中「第15条」「第1条」两条
        let r = search(&conn, "第1", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 2, "搜「第1」应恰好命中 2 条,实际: {}", r.len());
        let mut got: Vec<i64> = r.iter().map(|i| i.id).collect();
        got.sort_unstable();
        let mut want = vec![id15, id1];
        want.sort_unstable();
        assert_eq!(got, want, "命中的应是「第15条」「第1条」那两条");
    }

    #[test]
    fn search_glued_fragment_before_cjk_found() {
        let (conn, id15, _, _) = setup_glued_data();
        let r = search(&conn, "15条", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1, "搜「15条」应只命中 1 条,实际: {}", r.len());
        assert_eq!(r[0].id, id15);
    }

    #[test]
    fn search_glued_fragment_falls_back_to_original_text() {
        let conn = init_db_in_memory().expect("init 失败");
        let dir = test_images_dir();
        let id = items::insert_or_update(&conn, "示例第15讲到这里", &dir).unwrap().id;
        // 「讲」是单个汉字,bigram 原样保留、两侧不加空格,切出来末尾没有空格
        assert_eq!(bigram_cjk("示例第15讲"), " 示例 例第 15讲");
        // 分词列是「 示例 例第 15 讲到 到这 这里 」:「第15」在分词列查不到,按原文才查得到
        for q in ["第15", "示例第15"] {
            let r = search(&conn, q, 50, 0, &test_images_dir(), None).unwrap();
            assert_eq!(r.len(), 1, "搜「{q}」应恰好命中 1 条,实际: {}", r.len());
            assert_eq!(r[0].id, id, "搜「{q}」应命中「示例第15讲到这里」");
            assert_eq!(count(&conn, q, None).unwrap(), 1);
        }
    }

    #[test]
    fn search_complete_glued_token_still_found() {
        let (conn, id15, _, _) = setup_glued_data();
        // 完整一段「第15条」在整词段与原文兜底段都命中,合并去重后仍恰好 1 条
        let r = search(&conn, "第15条", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1, "搜「第15条」应恰好命中 1 条,实际: {}", r.len());
        assert_eq!(r[0].id, id15);
    }

    #[test]
    fn search_glued_query_fts_hits_first_then_fallback_no_duplicates() {
        let (conn, a, b, c) = setup_glued_merge_data();
        let merged = search(&conn, "示例 第1", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(merged.len(), 3, "应恰好命中 3 条,实际: {}", merged.len());
        let mut got: Vec<i64> = merged.iter().map(|i| i.id).collect();
        got.sort_unstable();
        let mut want = vec![a, b, c];
        want.sort_unstable();
        assert_eq!(got, want, "id 集合应为 A、B、C 三条");
        // 前段顺序与纯整词 FTS 一致(BM25 段不被兜底打乱)
        let fts_ids: Vec<i64> = search_by_fts(&conn, "示例 第1", i64::MAX, 0, None)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect();
        assert_eq!(fts_ids.len(), 2, "整词 FTS 段应命中 2 条(B、C)");
        let head: Vec<i64> = merged[..2].iter().map(|i| i.id).collect();
        assert_eq!(head, fts_ids, "结果前 2 条应按顺序等于整词 FTS 的 id 序列");
        // C 两边都命中,只出现一次
        assert_eq!(merged.iter().filter(|i| i.id == c).count(), 1, "C 只应出现 1 次");
    }

    #[test]
    fn search_glued_query_pages_cover_all_and_total_matches() {
        let (conn, _, _, _) = setup_glued_merge_data();
        let page0 = search(&conn, "示例 第1", 2, 0, &test_images_dir(), None).unwrap();
        let page1 = search(&conn, "示例 第1", 2, 2, &test_images_dir(), None).unwrap();
        assert_eq!(page0.len(), 2, "第 1 页应恰好 2 条");
        assert_eq!(page1.len(), 1, "第 2 页应恰好 1 条");
        let full = search(&conn, "示例 第1", 100, 0, &test_images_dir(), None).unwrap();
        let two_pages: Vec<i64> = page0.iter().chain(&page1).map(|i| i.id).collect();
        let full_ids: Vec<i64> = full.iter().map(|i| i.id).collect();
        assert_eq!(two_pages, full_ids, "两页按顺序拼起来应等于一次取全");
        assert_eq!(count(&conn, "示例 第1", None).unwrap(), 3);
    }

    #[test]
    fn search_glued_query_respects_kind_filter() {
        let conn = init_db_in_memory().expect("init 失败");
        let dir = test_images_dir();
        let plain = items::insert_or_update(&conn, "第1条 甲", &dir).unwrap().id;
        let link = items::insert_or_update(&conn, "https://example.com/第1示例", &dir).unwrap().id;
        let text_only = Some(&["text".to_string()][..]);
        let link_only = Some(&["subtype:link".to_string()][..]);

        let r = search(&conn, "第1", 50, 0, &test_images_dir(), text_only).unwrap();
        assert_eq!(r.len(), 1, "text 筛选应只命中普通文字那条");
        assert_eq!(r[0].id, plain);
        assert_eq!(count(&conn, "第1", text_only).unwrap(), 1, "text 筛选的 total 应一致");

        // 兜底段套筛选:链接那条只被兜底命中,筛选后应只剩它
        let r = search(&conn, "第1", 50, 0, &test_images_dir(), link_only).unwrap();
        assert_eq!(r.len(), 1, "subtype:link 筛选应只命中链接那条");
        assert_eq!(r[0].id, link);
        assert_eq!(count(&conn, "第1", link_only).unwrap(), 1, "subtype:link 筛选的 total 应一致");

        // 整词 FTS 段也套筛选
        let r = search(&conn, "示例 第1", 50, 0, &test_images_dir(), link_only).unwrap();
        assert_eq!(r.len(), 1, "混排查询 + subtype:link 应只命中链接那条");
        assert_eq!(r[0].id, link);
    }

    #[test]
    fn search_pure_cjk_query_not_affected() {
        let (conn, id15, id1, id2) = setup_glued_data();
        let (a, b, c) = insert_merge_fixture(&conn);
        // 「示例」纯汉字、不含混排词:走整词 FTS,不经原文兜底分支
        let r = search(&conn, "示例", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 5, "纯汉字查询应命中含「示例」的 5 条,实际: {}", r.len());
        let got: Vec<i64> = r.iter().map(|i| i.id).collect();
        assert!(!got.contains(&a), "不含「示例」的条目不应出现在结果里");
        let mut want = vec![id15, id1, id2, b, c];
        want.sort_unstable();
        let mut got_sorted = got;
        got_sorted.sort_unstable();
        assert_eq!(got_sorted, want);
        // count 与纯整词 FTS 的条数一致(没走兜底分支)
        let fts_n = search_by_fts(&conn, "示例", i64::MAX, 0, None).unwrap().len() as i64;
        assert_eq!(count(&conn, "示例", None).unwrap(), fts_n);
    }

    #[test]
    fn search_glued_query_ignores_null_or_invalid_text_blob() {
        let conn = init_db_in_memory().expect("init 失败");
        // 现行入库路径产不出这几种形态,手工直插构造:
        // 一条纯文本 blob 为 NULL、一条 blob 为坏字节,标题都含「第1」
        conn.execute(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title) \
             VALUES (1, 1, '第1条 空')",
            [],
        )
        .unwrap();
        let null_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, data_blob, size) \
             VALUES (?1, ?2, NULL, 0)",
            params![null_id, items::UTI_PLAIN_TEXT],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title) \
             VALUES (2, 2, '第1条 坏')",
            [],
        )
        .unwrap();
        let bad_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, data_blob, size) \
             VALUES (?1, ?2, X'FFFEFF', 3)",
            params![bad_id, items::UTI_PLAIN_TEXT],
        )
        .unwrap();
        // 对照①:一条正文正常的「第1」条目——搜索应恰好只命中它
        let dir = test_images_dir();
        let good_id = items::insert_or_update(&conn, "第1条 好", &dir).unwrap().id;

        // NULL / 坏字节 blob 都不算命中原文,也不应让搜索报错
        let r = search(&conn, "第1", 50, 0, &test_images_dir(), None)
            .expect("blob 为 NULL 或坏字节的条目不应让搜索报错");
        let got: Vec<i64> = r.iter().map(|i| i.id).collect();
        assert_eq!(got, vec![good_id], "应恰好命中正文正常的那一条");

        // 对照②:search_text 正常(整词段能命中)但纯文本 blob 是坏字节的条目——
        // 整词段命中它一次,坏字节 blob 不参与兜底,也不报错
        conn.execute(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, search_text) \
             VALUES (3, 3, '坏字节 但分词列正常', ?1)",
            params![&bigram_cjk("示例")],
        )
        .unwrap();
        let fts_bad_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, data_blob, size) \
             VALUES (?1, ?2, X'FF', 1)",
            params![fts_bad_id, items::UTI_PLAIN_TEXT],
        )
        .unwrap();

        let r = search(&conn, "示例 第1", 50, 0, &test_images_dir(), None)
            .expect("search_text 正常但 blob 坏字节的条目不应让搜索报错");
        let got: Vec<i64> = r.iter().map(|i| i.id).collect();
        assert_eq!(
            got.iter().filter(|&&id| id == fts_bad_id).count(),
            1,
            "整词段命中的坏 blob 条目应出现且只出现一次,实际: {:?}",
            got
        );
        assert!(got.contains(&good_id), "正文正常的条目应继续命中");
    }

    #[test]
    fn search_negative_limit_offset_clamped() {
        // 混排分支:负 offset 与 0 等价,负 limit 返回空页
        let (conn, _, _, _) = setup_glued_merge_data();
        let base: Vec<i64> = search(&conn, "示例 第1", 50, 0, &test_images_dir(), None)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect();
        let neg_offset: Vec<i64> = search(&conn, "示例 第1", 50, -1, &test_images_dir(), None)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect();
        assert_eq!(neg_offset, base, "负 offset 应与 0 等价");
        let neg_limit = search(&conn, "示例 第1", -1, 0, &test_images_dir(), None).unwrap();
        assert!(neg_limit.is_empty(), "负 limit 应返回空页,实际: {} 条", neg_limit.len());

        // 拼音直搜分支同样钳制:负 offset 与 0 等价
        let conn = setup_pinyin_data();
        let base: Vec<i64> = search(&conn, "keyi", 50, 0, &test_images_dir(), None)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect();
        let neg_offset: Vec<i64> = search(&conn, "keyi", 50, -1, &test_images_dir(), None)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect();
        assert_eq!(neg_offset, base, "拼音分支负 offset 应与 0 等价");
    }

    #[test]
    fn search_glued_fallback_reads_plain_text_row_only() {
        let conn = init_db_in_memory().expect("init 失败");
        // 多格式条目:纯文本行不含「第1」,HTML 行含「第1」——兜底只认纯文本那一行,不应命中它
        let formats = [
            items::FormatInput {
                uti: items::UTI_PLAIN_TEXT,
                data: "普通文字".as_bytes(),
                file_path: None,
            },
            items::FormatInput {
                uti: crate::clipboard::uti::UTI_HTML,
                data: "<b>第1</b>".as_bytes(),
                file_path: None,
            },
        ];
        items::insert_or_update_multi(
            &conn,
            &formats,
            crate::models::ContentKind::Text,
            "普通文字",
            &test_images_dir(),
        )
        .unwrap();
        let good_id = items::insert_or_update(&conn, "第1条 好", &test_images_dir()).unwrap().id;

        let r = search(&conn, "第1", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 1, "应只命中纯文本含「第1」的那条,实际: {}", r.len());
        assert_eq!(r[0].id, good_id);
    }

    #[test]
    fn search_two_glued_words_dedupe_across_words() {
        let conn = init_db_in_memory().expect("init 失败");
        let dir = test_images_dir();
        let both = items::insert_or_update(&conn, "[走查] 第15条 示例", &dir).unwrap().id;
        items::insert_or_update(&conn, "[走查] 第1条 甲", &dir).unwrap();
        items::insert_or_update(&conn, "[走查] 共15条 乙", &dir).unwrap();

        // 「第15条」同时被「第1」和「15条」兜底命中,跨词去重后只出现一次
        let r = search(&conn, "第1 15条", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 3, "两词合并去重后应恰好 3 条,实际: {}", r.len());
        let ids: Vec<i64> = r.iter().map(|i| i.id).collect();
        let mut unique = ids.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), 3, "每个 id 只应出现一次,实际: {:?}", ids);
        assert!(ids.contains(&both), "两边都命中的条目不应丢");
        assert_eq!(count(&conn, "第1 15条", None).unwrap(), 3);
    }

    #[test]
    fn search_glued_fallback_puts_pinned_first() {
        let conn = init_db_in_memory().expect("init 失败");
        let dir = test_images_dir();
        let pinned = items::insert_or_update(&conn, "第1条 旧置顶", &dir).unwrap().id;
        let recent = items::insert_or_update(&conn, "第1条 新未置顶", &dir).unwrap().id;
        // 两条都只被兜底命中;置顶条目的复制时间更早,未置顶的更近
        conn.execute(
            "UPDATE clipboard_items SET last_copied_at = 1000 WHERE id = ?1",
            params![pinned],
        )
        .unwrap();
        conn.execute(
            "UPDATE clipboard_items SET last_copied_at = 2000 WHERE id = ?1",
            params![recent],
        )
        .unwrap();
        items::toggle_pin(&conn, pinned).unwrap();
        // pinned_at 也固定成小值且未置顶那条更大:排序键的优先级必须是
        // pinned DESC 在 pinned_at 之前,单独靠 pinned_at 排不出置顶优先
        conn.execute(
            "UPDATE clipboard_items SET pinned_at = 100 WHERE id = ?1",
            params![pinned],
        )
        .unwrap();
        conn.execute(
            "UPDATE clipboard_items SET pinned_at = 9000 WHERE id = ?1",
            params![recent],
        )
        .unwrap();

        let r = search(&conn, "第1", 50, 0, &test_images_dir(), None).unwrap();
        assert_eq!(r.len(), 2, "应恰好命中 2 条,实际: {}", r.len());
        assert_eq!(r[0].id, pinned, "置顶那条应排前,即使复制时间与置顶时间都更早");
        assert_eq!(r[1].id, recent);
    }

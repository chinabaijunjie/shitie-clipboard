# 拾贴

> 拾起每一次复制,粘贴你想要的过去。

轻量常驻的剪贴板历史管理桌面应用。复制过的文字、图片、文件、链接,随手找回,一键回填。

## ✨ 特性

- **📋 全格式捕获** — 文字 / 富文本 / 图片 / 文件 / 链接 / Markdown,复制即收录
- **🔍 秒级搜索** — SQLite FTS5 全文检索 + 中文 bigram 分词,千条历史也不卡
- **⚡ 唤起即用** — 全局快捷键呼出 Spotlight 风格窗口,上下键选中,回车/双击回填
- **🗄️ 存储管理** — 按类型统计占用,一键清除历史,可设保留天数/容量/条数上限(改上限会立即按新上限清理一次,调小会删掉超出的部分)
- **📌 置顶** — 按 `P` 或点图钉置顶,置顶条目排最前、不参与自动清理,置顶条目不能删除
- **👁 右侧预览面板** — 选中条目的完整内容显示在右侧,超长条目自动加载全文
- **🀄 拼音直搜** — 搜索框直接输入拼音就能搜到中文条目,不依赖系统输入法
- **🔒 隐私守护** — 自动识别并过滤 API Key / Token / 私钥等敏感信息(可开关)
- **🎨 三套主题** — 深色 / 浅色 / 折中,半透明界面(透出桌面、不做模糊) + 窗口透明度可调
- **🔔 状态提示** — 快捷键被占用、事件监听失败、监听停止,右上角都有提示
- **🚀 常驻后台** — 系统托盘 + 开机自启,无感运行,不占注意力

## 📦 安装

### macOS

1. 从 [Releases](../../releases) 下载 `Shitie_x.x.x_aarch64.dmg`(Apple Silicon)或 `x64.dmg`(Intel)
2. 打开 DMG,拖动「拾贴」到 Applications
3. 首次打开:右键 → 打开(未签名需手动放行)

### Windows

1. 下载 `Shitie_x.x.x_x64-setup.exe`
2. 运行安装,SmartScreen 警告点「仍要运行」

## 🛠️ 技术栈

| 层 | 技术 |
|----|------|
| 桌面壳 + 后端 | Tauri 2(Rust 单进程,无 sidecar / 无 HTTP) |
| 前端 | React 18 + TypeScript + Vite |
| UI | Tailwind CSS + lucide-react |
| 剪贴板 | clipboard-rs(多格式读写 + 监听) |
| 存储 | rusqlite(bundled SQLite + FTS5 全文搜索) |

**架构亮点**:纯 Tauri 单进程——Rust 既是壳也是后端,前端通过 invoke 直接通信。轻量、启动快、零网络开销。

## 🔧 开发

### 环境要求

- Node.js 18+
- Rust(toolchain via [rustup](https://rustup.rs))
- [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)

### 本地运行

```bash
npm install          # 安装前端依赖
npm run tauri dev    # 开发模式(热更新 + Tauri 窗口)
```

### 测试 + 构建

```bash
npm test             # 前端测试(vitest)
npm run build        # 前端构建
(cd src-tauri && cargo test)  # Rust 测试
npm run test:typecheck  # 测试文件的类型检查
npm run verify       # 一键验收:前端 build + vitest + cargo test + 工作区干净断言
npm run tauri build  # 打包桌面应用(.app / .dmg / .exe / .msi)
```

`npm run verify` 是「任何改动完成」的标准,要在改动提交之后跑(第 4 件断言工作区干净)。第 3 件附带一道检查:跑 Rust 测试前后各数一次系统临时目录里的测试残留,跑一遍测试留下目录就会失败。

## 📁 工程结构

```
├── src/                     React 前端
│   ├── components/          SpotlightPanel(主面板) / SettingsPanel(设置) / ClipboardList(列表)
│   │                        / ItemPreviewPanel(预览) / StorageStatsPanel(存储统计)
│   │                        / ThemeSwitcher(主题) / ui/(组件出口)
│   ├── core/                api(invoke 封装) / events / settings / storage / types
│   │                        / theme / window / utils / constants / type-meta
│   ├── hooks/               useClipboardItems / useSettings / useItemFullText / useTauriEvent
│   │                        / useScrollBottomHint / useStorageStats / useWatcherStopped
│   ├── lib/                 utils(cn 等通用函数)
│   └── test/                测试底座(spotlightTestKit / setup)+ 文档同步守卫测试
├── src-tauri/               Tauri 2 Rust 层
│   └── src/
│       ├── lib.rs           应用装配(AppState + 命令注册)
│       ├── commands/        clipboard / settings / shortcut_status / ping 后端命令
│       ├── clipboard/       监听 + 捕获 + 分类 + 去重 + 敏感过滤 + 图片存储
│       ├── storage/         SQLite + FTS5 + schema 迁移 + 自动清理
│       ├── settings/        设置存取
│       ├── error.rs         AppError 错误契约
│       ├── models.rs        业务数据模型(与前端序列化对齐)
│       ├── window_control.rs  主窗口 show / hide / toggle
│       ├── macos_panel.rs   macOS NSPanel 集成(全屏应用上悬浮)
│       └── test_support.rs  测试共享夹具(临时目录 / 临时文件)
├── scripts/                 verify.sh(一键验收) + check-version-sync.cjs + git hooks
├── .github/workflows/       CI 跨平台打包(macOS / Windows)
└── wiki/                    项目知识库(本机维护,不进仓库)
```

## 🗺️ 开发路线

| 里程碑 | 内容 | 状态 |
|--------|------|------|
| **M0** | 架构清理 + Spotlight UI 骨架 | ✅ |
| **M1** | 剪贴板监听 + 存储 + 历史列表 + 回填 | ✅ |
| **M2** | 搜索(FTS5)+ 富文本/图片/文件多格式 | ✅ |
| **M3** | 常驻体验(快捷键 + 托盘 + 自启 + 设置 + 自动清理) | ✅ |
| **M4** | 打包 CI + 去重 + 敏感过滤 + UI 改造 + 多主题 | ✅ |

## License

MIT

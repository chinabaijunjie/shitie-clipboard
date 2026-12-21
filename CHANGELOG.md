# Changelog

> 本文件分两部分:
> - **上方**:本工程(clipboard-manager)自己的变更记录
> - **下方**(分割线后):模板母体 `tauri-sidecar-template` 的历史版本追溯(本工程出身参考,不再维护)

格式参考 [Keep a Changelog](https://keepachangelog.com/)，版本号遵循 [语义化版本](https://semver.org/)。

## [2.2.0] - 未发布

### 新增

- 列表里的图钉可以点了:点图钉 = 选中并置顶 / 取消置顶;没置顶的条目,图钉在鼠标悬停或选中时才显示。带 ⌘ / ⌃ / ⌥ 时删除、回填、置顶都不响应(留给全局快捷键)。
- 快捷键被别的应用占用时可见:右上角出现琥珀色提示「快捷键未生效，可能被其它应用占用；请到设置里更换」,点一下直达设置页更换快捷键。
- 后台事件监听注册失败时可见:会自动重试两次(1 秒、3 秒后各一次),仍失败时右上角琥珀色提示「事件监听失败，请重启应用」。
- 设置页内容有折叠时,底部提示「向下滚动查看更多」,滚一下就不再显示。

### 修复

- 从托盘「显示剪贴板」进入时不重置手工选中:只有面板从隐藏到显示才重置选中,面板已可见时再点托盘只是把它提到前面。
- 呼出面板时退出上一次残留的搜索,选中落到最新一条:呼出后直接回车,回填的不会是旧搜索结果。
- 回填时正文缺失的格式一律跳过(富文本、HTML、文件链接也在内,之前只对纯文本生效);全被跳过时提示「内容缺失,没有可回填的格式;这条记录可能已损坏,可删除后重新复制」。
- 搜索时类型筛选生效:先选类型再搜,结果按类型过滤,不再混入其它类型。
- 设置页「共 N 条」把链接和 Markdown 也算进去了。

### 变更

- 「存储占用」按图片在磁盘上的实际大小统计(之前图片按 0 计;升级时数据库自动把存量图片记录补成文件大小)。**升级后这个数字会明显变大,不是数据变多了。**
- 设置里改动保留天数 / 容量上限 / 条数上限任一项后,立即按新上限清理一次(调小会删掉超出的部分);清理失败有独立错误码,界面跟着已保存的设置走。

### 内部

- 日志时间戳改本地时间;日志不再写剪贴板内容(捕获只记类别和标题字符数,回填只记格式清单)。
- 新增命令清单两端对账测试:给后端加命令必须前后端两边一起加,漏一边测试就红。
- 测试有了共享的临时目录 / 临时文件助手(离开作用域自动删),跑测试不再往系统临时目录留东西;`npm run verify` 跑 Rust 测试前后各数一次测试残留,留下目录就失败。
- 清掉注释和测试用例名里的内部编号与施工叙述;Rust 测试模块挂载统一成文件级 `#[path]` 写法。
- 对外文档对齐现状:README 的功能清单和快捷键表改准,DEVELOPMENT 的工程结构按实际目录重写。
- 去掉三个没用到的依赖(`zustand`、`@radix-ui/react-slot`、`class-variance-authority`,脚手架遗留,代码里零引用)。
- 依赖升级:`zod` 4.4.3 → 4.6.7(修掉一个已知的高危漏洞:校验超大集合时内存耗尽;本应用校验的都是自己后端的数据,实际不可达)。

## [2.1.1] - 2026-12-21

### 修复

- 置顶的条目不能删除:选中置顶条目按 ⌫ / Delete 不会删除,底栏提示「置顶条目不能删除，先按 P 取消置顶」;按 P 取消置顶后才能删。后端存储层同样拦截。
- 按 P 置顶后选中的还是同一条:置顶 / 取消置顶后接着按 P、⌫、回车,作用的都是它;删除后选中移到相邻条目。
- 搜索框里 ↓ / ↑ / 回车可用:呼出 → `/` → 打字 → ↓ → 回车这条链路走得通(回车回填选中的那条,没有选中时回填结果第一条)。Esc 两段式不变。
- 搜索框不再弹系统的「自动更正 / 自动大写」建议浮层:之前浮层会把 ↓ 和回车吃掉。
- 清除历史失败有提示:面板内红字「清除失败:…」;确认状态下按 Esc 可取消;确认按钮写明「确定清除?不可撤销(含 N 条置顶)」。
- 剪贴板监听意外停止时可见:右上角状态点变红并显示「监听已停止，请重启应用」,进设置页再回来提示仍在。
- 回填失败后不再漏记下一次复制:写剪贴板失败时会清掉「自身写入」标志;回填成功后不会被当成一次新复制(复制次数不增加)。
- 读取 / 保存设置遇到内部锁异常不再崩溃,改为报错;敏感内容过滤在设置未就绪时按「开启」处理。
- 纯文本格式的正文缺失(数据库里内容为空)时不再写出空白,改为提示「无可回填的格式」(仅纯文本;富文本、HTML、文件链接格式不在此列)。

### 变更

- 面板每次呼出默认选中最新一条(有置顶则是置顶区最上面那条):呼出后直接回车即可回填,↑↓ 从它开始移动。注意:⌫ 也会直接作用在这一条上(删除无确认,同之前)。

### 内部

- 新增面板键盘交互测试底座;错误码、统计模型、事件名两端镜像锁测试。
- 两条靠墙钟保证顺序的随机失败测试改为确定性;测试临时目录名加进程号与自增序号,并行不再撞名。

## [2.1.0] - 2026-10-14

### 新增

- 右侧预览面板:窗口改为左右分栏(左列表约 70%、右预览约 30%),选中条目的完整内容和类型、时间、次数、路径等显示在右侧;列表行高统一,不再「选中后展开三行」;超长条目自动拉取全文预览。
- 拼音直搜:搜索框直接输入拼音就能搜到中文条目,不依赖系统输入法;为规避全屏应用里系统输入法候选窗不显示的问题,面板显示时临时切到 ABC 输入源、隐藏后恢复。
- 列表分页 + 无限滚动:不再只能看到前 50 条,滚动到底自动加载下一页;历史上限新增 1000 档。

### 变更

- 窗口尺寸从 600×600 改为 950×584。

### 内部

- 合并前代码审查修掉的问题:列表总数虚增(重复复制同一条也 +1)、搜索请求返回乱序时的竞态、图片对象泄漏、数据库迁移的版本号判断。

## [2.0.2] - 2026-08-30

### 修复

- 重启电脑或应用后托盘出现多个图标(多开):macOS 上防多开的单实例锁此前从未生效,改为临时目录下的绝对路径;锁初始化失败会写日志。

### 内部

- 开发调试用的构建不再注册开机自启,避免登录项指向调试版。

## [2.0.1] - 2026-08-21

### 修复

- 回填某些纯中文标题的条目时应用直接崩溃(标题 ≥14 个汉字时,诊断日志按字节截断切在字符中间),改为按字符截断。

### 变更

- README 补充 macOS「应用已损坏」的处理办法、内存占用说明、应用截图;敏感信息过滤的说明改写为「范围有限」并加了安全警告;快捷键标注为可自定义。

## [2.0.0] - 2026-08-11

### 新增

- 置顶:选中条目按 P 置顶 / 取消置顶,置顶条目排在列表最前、不参与自动清理。
- macOS 全屏应用(如 Safari / Chrome 的全屏模式)上也能用快捷键呼出面板。

### 变更

- README 重写为面向用户的说明(安装 / 使用 / 快捷键 / 常见问题),原开发文档改名为 `DEVELOPMENT.md`;底栏右下角显示版本号。

### 内部

- 开源准备:清理个人信息、应用标识脱敏。

## 1.0.x 及更早(无逐版记录)

更早的版本没有逐版记录:2026-08-05 ~ 08-10 期间完成了采集入库、全文搜索、图片与文件支持、托盘常驻、开机自启、设置面板、三套主题、存储统计、类型筛选、敏感信息过滤,以及 Windows 适配(剪贴板格式兼容、防多开、窗口拖动)和跨平台自动打包,并定名「拾贴」。

## 早期记录(无版本号)

### M0 架构清理 + Spotlight UI 骨架

本工程从模板 `tauri-sidecar-template` 复制创建后,执行的首次架构改造:
从「Tauri + Python sidecar 双进程模板」改造为「纯 Tauri 单进程剪贴板工具骨架」。

**删除**(sidecar 架构产物):
- `backend/` 整个目录(35 个 Python 文件:FastAPI + SQLAlchemy + alembic + tests)
- `src-tauri/src/sidecar.rs`(817 行三重兜底进程管理,方法论已归档)
- `scripts/build-sidecar.sh` + `scripts/init-project.sh`(模板母体专用脚本)
- 前端 axios / antd / @ant-design/icons / react-router-dom 依赖

**新增**(剪贴板工具骨架):
- `src-tauri/src/error.rs` — AppError 错误契约(`{code, message}` 序列化)
- `src-tauri/src/commands/` — ping 探活 command(M1+ 加 clipboard/storage)
- `src/components/SpotlightPanel.tsx` — Spotlight 风格主面板(invoke ping 探活)
- `src/core/api/invoke.ts` — Tauri invoke 通信层封装(call + InvokeError)
- `tailwind.config.js` + `src/index.css` — Tailwind + shadcn 主题变量
- `src/lib/utils.ts` — shadcn cn() helper

**改造**:
- Rust 侧:tokio features 收紧(删 process/fs/io-util)+ Spotlight 窗口配置(无边框/透明/置顶)
- 前端:换栈 Tailwind + shadcn/ui,删 SetupGate 启动守卫,删 styles 旧样式
- 文档:定位从「模板母体」改为「剪贴板应用」,回流机制归档

**验证**:cargo check 零 warning + cargo test ping 通过 + npm build 41 modules + npm test 7 passed

详见 `wiki/dev/m0-plan.md` + `wiki/dev/progress.md`。

### 模板同步评估(2026-10-26)

- 模板 v1.13.x「sidecar 端口共存修复」回流评估 → **不适用**(M0 已剥离 sidecar,
  无端口无杀戮路径,single-instance 已有等价实现;本工程实测复核通过)。
  证据与三层修复对照表见 `wiki/dev/template-sync-v1.13-port-coexistence.md`。

---

## 以下为模板母体历史(本工程出身参考,不再维护)

> 本工程 2026-08-05 从模板 `tauri-sidecar-template` 复制创建。
> 下方是模板母体的版本变更记录,保留作为出身参考。本工程自己的变更记录在上方。

## [1.2.0] - 2026-07-03

### 新增版本 bump 规则 + 模板↔子工程同步锚点机制

完善回流机制的执行细节，让版本号真正可操作：

**新增规则**（`wiki/process/template-evolution-guide.md` 版本约定节扩充）
- bump 责任分工：MAJOR 用户触发 / MINOR+PATCH AI 主动 bump
- bump 触发表：回流新增→MINOR / 修正优化→PATCH / 大工程完成→MAJOR
- bump 必须同步 3 处：progress.md（版本号真相源）+ CHANGELOG.md（详情）+ log.md（结构变更）
- 版本号 = 同步锚点：子工程记录「基于模板 vX.Y.Z 起步」，对照模板当前版本判断该同步哪些回流条目

## [1.1.0] - 2026-07-03

### 回流 pixel-matrix Stage 5A（剥离 sidecar 改 Rust 原生后端）

来源：[pixel-matrix](https://github.com/) 子工程 Stage 5A（剥离 Python sidecar 改 Rust 原生后端）。
回流 commit：`3659169`。

**新增方法论**
- ⭐ `wiki/process/sidecar-to-rust-migration-guide.md`（236 行）— sidecar → Rust 原生后端迁移指南
  - 何时该迁移 / 不该迁移的决策原则
  - 迁移触点清单（Python/Rust/前端/打包链/错误契约/Cargo features/数据目录）
  - 启动守卫改造（Tauri v2 setup 时序坑，指针 constraints.md）
  - Tauri Command 错误契约（AppError 序列化）
  - 其他注意点（tokio features 收紧 / 文件 IO 用 spawn_blocking / 删 sidecar 留档）
- `wiki/architecture/constraints.md` 新增「Tauri v2 setup 时序坑」节
  - setup 内 emit 事件会被丢弃的根因（setup 早于 WebView JS）+ 修正方案（invoke 探活）+ 反模式
  - 官方文档 + 社区确认链接

**索引同步**
- `wiki/index.md` 速查表 + 分类导航新增入口

### 通用化处理

- 内容已通用化：剥离 pixel-matrix 业务（图片/Provider/Skill 等），只保留迁移方法论
- 时序坑段标注「当前模板用 HTTP 轮询不受影响，子工程剥离 sidecar 时必踩」
- 去重：migration-guide §三改为指针，权威定义集中在 constraints.md（避免双处维护）

## [1.0.0] - 2026-06-29

### 初始落地

从 [ai-audiobook](https://github.com/) 项目沉淀的通用工程模板，10 个 commit：

**代码骨架**
- Tauri 2 + React 18 + TS 工程骨架
- Python sidecar 进程管理（三重兜底 + 健康检查，⭐ S 级资产）
- FastAPI sidecar 骨架（health/status + core 分层 + alembic）
- 示例 CRUD（items）全链路 + 第一个 migration
- 前端 core 骨架（api client + 启动守卫 SetupGate）
- 示例 HomePage（调 /api/items 全链路）+ UI 组件
- 工程质量基线（ruff/mypy/pytest + conftest + 18 tests）
- PyInstaller sidecar 打包脚本（onefile，31M binary）

**方法论套件**
- ⭐ engineering-principles 20 条通用工程纪律（含 v4.0 新增 §1.17-§1.20 + 扩展 §1.5/§1.7/§1.10）
- ai-collaboration-style 协作风格 13 条 + 分块逐项决策
- session-checklist 会话收尾 8 步清单
- code-review-checklist 三套 review 清单
- knowledge-base-guide 知识库防膨胀规范
- dual-tool-sync 双工具同步契约 + pre-commit hook

**进化基础设施**
- template-evolution-guide 回流机制（母体进化核心）
- README 进化模式说明
- CHANGELOG 版本追溯

**验证**：tauri dev 起空窗 + sidecar health 200 + items CRUD 全链路 + 打包 binary 可运行。

### 通用化处理（从 ai-audiobook 迁移时的裁剪）

- 剔除所有有声书业务（TTS/LLM引擎/角色/音色/卡片/工作流/MPS约束/进程级拆分）
- sidecar.rs：CONDA_PYTHON 硬编码 → SIDECAR_DEV_PYTHON 环境变量；去 identifier 改名迁移 / MPS 注入
- errors.py：去业务错误码（NARRATOR/CHARACTER/VOICE 等 9 个），留通用错误码
- paths.py：去 CosyVoice/models/voices 业务路径，留 frozen 双模式核心
- design-tokens.css：紫罗兰/琥珀品牌色 → 通用中性色 + 蓝主色
- engineering-principles：去 AI 推理专属案例（§1.14 质量优先体验的有声书案例），换通用表述
- 保留最小 items CRUD 示例让模板跑得起来

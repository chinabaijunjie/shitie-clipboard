# scripts/ 说明书

> 本目录是拾贴的工具脚本目录。**给人和大模型看的说明书**——看不懂脚本代码时,读这里。

---

## hooks/pre-commit — 提交前两道检查

钩子依次跑两道,任一不过就阻塞 commit:

1. **版本号一致性检查**(总是跑):`node scripts/check-version-sync.cjs --staged`——验的也是暂存区版本,见下节
2. **双工具同步检查**(暂存区里有 `CLAUDE.md` / `AGENTS.md` 的改动(含删除、改名)时跑):
   检查 `CLAUDE.md` ↔ `AGENTS.md` 同步状态(AGENTS.md 改动除 §8 外必须同步到 CLAUDE.md)。
   比的是**暂存区**里的两份文件(将提交的内容),不是工作区

### 双工具检查的设计

1. 对两个文件做 normalization(消除已知允许的差异:AGENTS.md §8 受保护段、视角词、时间戳等,
   允许的差异清单见 `wiki/process/dual-tool-sync.md`;被拦时钩子会把这份清单原样打出来)
2. normalization 后做 diff,应该为空
3. 不为空 → 列出未同步差异 + 阻塞 commit
4. 兜底:确认为误报时 `git commit --no-verify` 跳过,并在 `wiki/process/dual-tool-sync.md` 补规则

### 失败关闭

「没查成」不算「没问题」,下面几种情况一律阻塞 commit 并出声:

- 不在 git 仓库里:第 1 道读不到暂存区,转述 git 报错首行后退出 1
- 找不到 `node` / `git` 命令(含不可执行):人话提示后退出 1
- git 命令没跑成(index 损坏之类):转述 git 报错的首行,退出 1
- 本次提交会让规则文档**只剩一份**或**两份都没了**:阻塞并出声。只有**这次提交**让规则文档掉到不足两份
  (两份→一份 / 两份→零份 / 一份→零份)才阻塞;仓库(HEAD)和本次提交一致地只有一份、或两份从未入库时
  跳过并出声(不是这次提交造成的)
- 内容不是 UTF-8 文本(两份规则文档与四个版本号文件都算;开头的 BOM 会忽略):阻塞

部分提交(`git commit <路径>`)时 git 给钩子的是临时索引,钩子读到的正是将提交的内容,属预期行为。

### 安装(钩子要符号链接进 `.git/hooks/` 才生效)

```bash
cd <工程根目录>
ln -sf ../../scripts/hooks/pre-commit .git/hooks/pre-commit
```

> ⚠️ 历史教训(2026-12-04):本工程从创建起这个钩子就没装进 `.git/hooks/`,所以下面三处存量失效
> 一直没暴露,装上后立刻全红——① 版本号检查不认 `constants.ts` 派生自 `package.json` 的写法;
> ② 归一化规则跟不上两份文件的现行文案,两处已修;③ 失败关闭与读暂存区(验将提交的内容)也是
> 同日审查后补上的。「依赖应该有钩子」不如验证钩子真的在跑、能红能绿。

行为锁:`src/test/dual-tool-sync.test.ts`——`normalize()` 纯函数层(含「真仓库 golden」:两份文件归一化后
必须相等)+ 整钩子层(临时 git 仓库夹具),条数以 `npx vitest run src/test/dual-tool-sync.test.ts` 实跑为准。
钩子是 Python 脚本而本工程没有 Python 测试运行器,测试用 `python3 -B` 驱动:`-B` 不写字节码——import 式
加载会在 `scripts/hooks/` 下写 `__pycache__`,`.gitignore` 虽有兜底,仓库不想留这种产物,所以测试断言的是
「跑完真的一个都不新增」。

详见 `wiki/process/dual-tool-sync.md`。

---

## check-version-sync.cjs — 版本号一致性检查

版本号单一真相源是 `package.json`,另两处跟随,三处必须相等:

| 文件 | 取什么 |
|---|---|
| `package.json` | 顶层 `version`(真相源;`JSON.parse` 后取) |
| `src-tauri/Cargo.toml` | `[package]` 段的 `version`(依赖段里的不算) |
| `src-tauri/tauri.conf.json` | 顶层 `version`(嵌套的不算) |

`src/core/constants.ts` 的 `APP_VERSION` 必须**派生自** `package.json`(`import pkg` + `= pkg.version`);
写死字面量的旧写法仍当第 4 处版本号一起比对;来源看不出 → 红(失败关闭)。

报错分两种,别混:**「取不到」**(文件格式变了、读不到文件——点名文件,提示更新取值方式)和
**「不一致」**(版本号没对齐)。取不到不等于一致,同样退出 1。

- 用法:`node scripts/check-version-sync.cjs [--staged]`;退出码 0 = 一致,1 = 不一致 / 取不到 / 没跑成。
  pre-commit 钩子传 `--staged`(读暂存区,验将提交的内容);人手动跑不带参数(读工作区)
- 行为锁:`src/test/version-sync.test.ts`(在临时目录搭夹具、把脚本拷进夹具跑副本,条数以
  `npx vitest run src/test/version-sync.test.ts` 实跑为准)

---

## macOS 系统 bash 3.2 兼容(写 shell 脚本前扫一遍)

> 同步自模板 v1.24.0(母工程 `tauri-sidecar-template` 的「mac-kanban 回流」批次)。本工程 git 里的 shell 脚本
> 目前只有 `verify.sh`(2026-12-04 实测:下述第一条坑 0 命中;本机 `/bin/bash` 是 3.2.57)。

- macOS 自带的 `/bin/bash` 是 3.2,和 Linux 上的 bash 4+ 行为不同;新写的 shell 脚本以它实跑过再交付
- **`$var` 后面紧跟全角字符**(中文标点、汉字)会把全角字符的字节并进变量名,展开成未定义变量
  (开了 `set -u` 直接报 unbound variable)——变量展开一律写 `${var}`
- **没有 `wait -n`**(报 `wait: -n: invalid option`)——限流要等「任意一个任务结束」时,用轮询任务数替代

---

## 历史脚本(已删)

M0 架构清理时删除了以下模板母体专用脚本(本工程作为子工程不再需要):

- `init-project.sh` — 模板母体创建新子工程用,子工程本身不需要
- `build-sidecar.sh` — PyInstaller 打包 sidecar binary,sidecar 架构已删除

> 这些脚本在模板母体仍保留。

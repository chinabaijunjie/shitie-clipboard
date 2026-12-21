#!/usr/bin/env bash
# verify.sh — 一键验收门禁（本工程四件套）
#
# 同步自模板 tauri-sidecar-template v1.11.1（源头 ai-drama-studio），2026-10-28 本工程化：
# 模板版是 build + vitest + pytest + 工作区干净；本工程无 Python 后端，第 3 件换 cargo test。
#
# 四件套：前端 build 零错误 + 前端 vitest 全绿 + Rust cargo test 全绿 + 工作区干净断言。
# 第 3 件附带：跑前跑后对比系统临时目录里的测试残留，变多即失败。
# 「任何改动，verify 全绿才算完成」；第 4 项把「验证后不留脏」固化为断言。
#
# 用法：
#   npm run verify
#
# 注意：第 4 项要求工作区干净 → 常规用法是改动 commit 后跑最终验收；
#   开发中自查可先跑前 3 件（npm run build && npm test && cd src-tauri && cargo test）。

set -euo pipefail
cd "$(dirname "$0")/.."

echo "━━━ 1/4 前端 build ━━━"
npm run build

echo "━━━ 2/4 前端测试（vitest）━━━"
npm run test

echo "━━━ 3/4 Rust 测试（cargo test）━━━"

# ─── 第 3 件附带:跑前跑后数系统临时目录里的测试残留,变多就失败 ───
# 测试残留的三类名字(与一次性清理脚本同一份口径):
#   ① 测试目录 <六个前缀|x-test>-<数字>(-<数字>){0,2}   ② 测试锁 shitie-clipboard-lock.test-<数字>
#   ③ 测试临时图片 (shitie-v6|x)-<数字>-<数字>-<数字>.png
# 正式版应用的锁 $TMPDIR/shitie-clipboard-lock 没有 .test- 后缀,不在其中、永不被数进来。
# 「守卫写丢」这种错测试自己抓不住(用例照样全绿),只能靠这里的前后对比发现。
# 若有别的会话同时在跑测试,它跑到一半的目录会被数进来而误报一次——等它跑完重跑即可。
TEST_RESIDUE_RE='^(clipboard-cmd-test|clipboard-items-test|clipboard-search-test|clipboard-cleanup-test|clipboard-test|clipboard-items-deltest|x-test)-[0-9]+(-[0-9]+){0,2}$|^shitie-clipboard-lock\.test-[0-9]+$|^(shitie-v6|x)-[0-9]+-[0-9]+-[0-9]+\.png$'

list_test_residue() {  # 列出当前系统临时目录里的测试残留(每行一个名字)
  local t="${TMPDIR:-/tmp}"   # 与 Rust std::env::temp_dir 同口径:TMPDIR 没设或为空就落在 /tmp
  t="${t%/}"
  [ -n "$t" ] && [ -d "$t" ] || return 0
  ls -1 "$t" 2>/dev/null | grep -E "$TEST_RESIDUE_RE" || true
}

residue_before="$(mktemp -t shitie-verify-residue)"; residue_after="$(mktemp -t shitie-verify-residue)"
trap 'rm -f "$residue_before" "$residue_after"' EXIT
list_test_residue > "$residue_before"
echo "跑前测试残留:$(wc -l < "$residue_before" | tr -d ' ') 项"

(cd src-tauri && cargo test)

list_test_residue > "$residue_after"
echo "跑后测试残留:$(wc -l < "$residue_after" | tr -d ' ') 项"
if [ "$(wc -l < "$residue_after" | tr -d ' ')" -gt "$(wc -l < "$residue_before" | tr -d ' ')" ]; then
  echo "❌ 跑一遍测试在系统临时目录里留下了东西(测试临时目录 / 锁文件没有自动删):"
  comm -13 "$residue_before" "$residue_after" | sed 's/^/  /'
  echo "   常见原因:测试里把目录守卫当场丢掉(如 test_images_dir().to_path_buf()),用例照样绿、只是留下目录。"
  exit 1
fi

echo "━━━ 4/4 工作区干净断言 ━━━"
if [ -n "$(git status --porcelain)" ]; then
  echo "❌ 验证后工作区不干净（测试产物泄漏或未提交改动）："
  git status --porcelain
  exit 1
fi

echo "✅ verify 四件套全部通过（含工作区干净断言）"

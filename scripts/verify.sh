#!/usr/bin/env bash
# verify.sh — 一键验收门禁（本工程四件套）
#
# 同步自模板 tauri-sidecar-template v1.11.1（源头 ai-drama-studio），2026-10-28 本工程化：
# 模板版是 build + vitest + pytest + 工作区干净；本工程无 Python 后端，第 3 件换 cargo test。
#
# 四件套：前端 build 零错误 + 前端 vitest 全绿 + Rust cargo test 全绿 + 工作区干净断言。
# 第 3 件附带：跑前跑后对比系统临时目录里的测试残留——比的是名字集合不是数量，出现新残留即失败；
#   读不了系统临时目录直接失败（不当作没有）；测试用的名字前缀必须都进残留口径（TEST_RESIDUE_RE），自检不过即失败。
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

# ─── 第 3 件附带:跑前跑后对比系统临时目录里的测试残留,出现新名字就失败 ───
# 测试残留的三类名字:
#   ① 测试目录 <六个前缀|x-test>-<数字>(-<数字>){0,2}   ② 测试锁 shitie-clipboard-lock.test-<数字>
#   ③ 测试临时图片 (shitie-v6|x)-<数字>-<数字>-<数字>.png
# 正式版应用的锁 $TMPDIR/shitie-clipboard-lock 没有 .test- 后缀,不在其中、永不被数进来。
# 「守卫写丢」这种错测试自己抓不住(用例照样全绿),只能靠这里的前后对比发现。
# 比的是名字集合不是数量:「旧残留消失 + 新残留出现」数量不变也照样报;旧残留变少不算失败。
# 读不了系统临时目录时这道检查直接失败,不当作没有残留——它是门禁,宁可误报不可哑掉。
# 残留口径自检:src-tauri 里每个测试用到的名字前缀都必须出现在 TEST_RESIDUE_RE 里,
#   否则这道对比对它视而不见——自检直接失败并点名是哪个前缀。
# 若有别的会话同时在跑测试,它跑到一半的目录会被数进来而误报一次——等它跑完重跑即可。
TEST_RESIDUE_RE='^(clipboard-cmd-test|clipboard-items-test|clipboard-search-test|clipboard-cleanup-test|clipboard-test|clipboard-items-deltest|x-test)-[0-9]+(-[0-9]+){0,2}$|^shitie-clipboard-lock\.test-[0-9]+$|^(shitie-v6|x)-[0-9]+-[0-9]+-[0-9]+\.png$'

# 列出当前系统临时目录里的测试残留(每行一个名字);读不了目录就报错返回 1,不当作没有
list_test_residue() {
  local t="${TMPDIR:-/tmp}"   # 与 Rust std::env::temp_dir 同口径:TMPDIR 没设或为空就落在 /tmp
  local listing
  t="${t%/}"
  [ -n "$t" ] && [ -d "$t" ] || return 0
  if ! listing="$(ls -1 "$t" 2>/dev/null)"; then
    echo "❌ 读不了系统临时目录 $t,测试残留检查做不了(不当作没有残留)" >&2
    return 1
  fi
  printf '%s\n' "$listing" | grep -E "$TEST_RESIDUE_RE" || true
}

# 残留口径得盖住所有测试用的名字前缀:新加的测试助手前缀没进 TEST_RESIDUE_RE,这道检查就对它视而不见
check_residue_covers_test_prefixes() {
  local prefixes prefix
  prefixes="$(grep -rhoE '(TestDir::new|TempFile::create)\("[^"]+"' src-tauri/src | sed -E 's/.*\("//; s/"$//' | sort -u || true)"
  case "$prefixes" in *x-test*) ;; *) echo "❌ 没扫到测试用的名字前缀(至少应有 x-test),残留口径自检失效"; return 1 ;; esac
  while IFS= read -r prefix; do
    printf '%s' "$TEST_RESIDUE_RE" | grep -qE "(^|[|(])${prefix}([|)])" && continue
    echo "❌ 测试用了残留口径外的名字前缀「${prefix}」,scripts/verify.sh 的 TEST_RESIDUE_RE 要补上"
    return 1
  done <<< "$prefixes"
}

# 跑前跑后比名字:有新出现的残留就列出来并返回 1(调用方靠 set -e 退出)
fail_if_residue_added() {  # $1 = 跑前清单文件  $2 = 跑后清单文件
  local added
  added="$(comm -13 "$1" "$2")"
  [ -n "$added" ] || return 0
  echo "❌ 跑一遍测试在系统临时目录里留下了东西(测试临时目录 / 锁文件没有自动删):"
  printf '%s\n' "$added" | sed 's/^/  /'
  echo "   常见原因:测试里把目录守卫当场丢掉(如 test_images_dir().to_path_buf()),用例照样绿、只是留下目录。"
  return 1
}

residue_before="$(mktemp -t shitie-verify-residue)"; residue_after="$(mktemp -t shitie-verify-residue)"
trap 'rm -f "$residue_before" "$residue_after"' EXIT
check_residue_covers_test_prefixes
list_test_residue > "$residue_before"
residue_before_count="$(wc -l < "$residue_before" | tr -d ' ')"
echo "跑前测试残留:$residue_before_count 项"

(cd src-tauri && cargo test)

list_test_residue > "$residue_after"
residue_after_count="$(wc -l < "$residue_after" | tr -d ' ')"
echo "跑后测试残留:$residue_after_count 项"
fail_if_residue_added "$residue_before" "$residue_after"

echo "━━━ 4/4 工作区干净断言 ━━━"
if [ -n "$(git status --porcelain)" ]; then
  echo "❌ 验证后工作区不干净（测试产物泄漏或未提交改动）："
  git status --porcelain
  exit 1
fi

echo "✅ verify 四件套全部通过（含工作区干净断言）"

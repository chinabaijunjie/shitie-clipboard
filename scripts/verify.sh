#!/usr/bin/env bash
# verify.sh — 一键验收门禁（本工程四件套）
#
# 同步自模板 tauri-sidecar-template v1.11.1（源头 ai-drama-studio），2026-10-28 本工程化：
# 模板版是 build + vitest + pytest + 工作区干净；本工程无 Python 后端，第 3 件换 cargo test。
#
# 四件套：前端 build 零错误 + 前端 vitest 全绿 + Rust cargo test 全绿 + 工作区干净断言。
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
(cd src-tauri && cargo test)

echo "━━━ 4/4 工作区干净断言 ━━━"
if [ -n "$(git status --porcelain)" ]; then
  echo "❌ 验证后工作区不干净（测试产物泄漏或未提交改动）："
  git status --porcelain
  exit 1
fi

echo "✅ verify 四件套全部通过（含工作区干净断言）"

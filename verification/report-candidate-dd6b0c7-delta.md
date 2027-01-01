# dx-compass 候选 dd6b0c7 delta 复验（CAND-1 修复）

- 分支 / 提交：`release/0.4.28-candidate` / `dd6b0c7`（`#14 @ 52f7899` + `#15 @ bd1c8ff`）
- delta 范围：`1c6ea9f..dd6b0c7`，6 文件 6 行，仅 import 说明符加 `?v=2.4.1`（无逻辑改动）
- 日期：2027-01-02
- **结论：通过（Pass），可发版。** CAND-1 已修复，无新增问题。

## 1. 6 处 import 全带版本位 —— 通过

| 文件 | 结果 |
| --- | --- |
| `public/js/main.mjs` | `./settings-model.mjs?v=2.4.1` |
| `public/js/pages/op-page.mjs` | `../settings-model.mjs?v=2.4.1` |
| `public/js/pages/qso-page.mjs` | `../settings-model.mjs?v=2.4.1` |
| `public/js/pages/spot-page.mjs` | `../settings-model.mjs?v=2.4.1` |
| `public/js/pages/band-stats-page.mjs` | `../settings-model.mjs?v=2.4.1` |
| `public/js/pages/settings-page.mjs` | `../settings-model.mjs?v=2.4.1` |

`grep "settings-model.mjs'" public --include=*.mjs --include=*.html` → **无裸导入残留**（0 命中）；带版本位命中 6 处，全部同一版本。

## 2. 模拟旧缓存下不再报模块导出错误 —— 通过

拦截策略：裸 URL `settings-model.mjs` 回**旧内容**（`origin/main` 那份，无 `bandOfKhz`），`?v=2.4.1` 走网络取**新内容**。

```
GET /js/settings-model.mjs?v=2.4.1  200  bandOfKhz= true   cache-control: public, max-age=0
settings-model 请求过的 URL ["?v=2.4.1"]
模块错误 []
```

- 页面只请求了 `?v=2.4.1`，**从未请求裸 URL**（旧内容拿不到）。
- `does not provide an export named 'bandOfKhz'` 不再出现，整站 JS 正常启动。
- 对照上一轮同一模拟（`1c6ea9f`）：当时必现该 `pageerror`，本次为 0。

## 3. 各页面初始化 —— 通过

| 视图 | 结果 |
| --- | --- |
| SPOT | PASS（`#grid` 渲染，视图文案正常） |
| QSO | PASS（`#qsoView` 渲染，频率/呼号/信号栏正常） |
| OP | PASS（席位 1 · OP BG7TV · PC-A · Radio 1 正常出卡） |
| Band Stats | PASS（`#bandStatsView` 标题/速率/各波段表正常） |
| 设置 | PASS（`#setMyCall`/`#setGrid` 正常加载） |

切视图过程中唯一 4xx 是 `/api/analysis/paths?hours=2` 的 400——该端点本就与本次 delta 无关（无分析数据时的既有返回，上一轮同样存在），不影响页面初始化。

## 4. 候选相对 main 的统计 —— 一致

```
$ git diff --shortstat origin/main...dd6b0c7
 32 files changed, 1944 insertions(+), 142 deletions(-)
```

与上一轮 `1c6ea9f` 完全一致（本次 delta 是 6 处等量替换，不改变行数）。

## 5. 套件

| 套件 | 结果 |
| --- | --- |
| op-band-link、op-seat-model、op-first-paint、architecture、i18n-dictionary、devices、devices-error-codes、device-access、custom-kernel、custom-transport、shared-core、main-i18n、wall-server | **365 通过 / 0 失败**（[证据](evidence/cand2-suite.txt)） |

（全量 1070 在上轮 `1c6ea9f` 已跑过；本次 delta 仅改 import 说明符，未新增/修改任何测试或逻辑，故按「只验 delta」口径跑相关套件。）

## 6. 环境

- 隔离实例：`git archive dd6b0c7` → `/tmp/dx-e2e/app`，`-p 57581`，全新 SQLite；OP 夹具（电台/矩阵/三副天线）+ N1MM `RadioInfo` 注入。
- 未接触测试服；未合并、未打 tag、未发版；版本号仍 `0.4.27`。
- 实例与浏览器已停止，`/tmp/dx-e2e` 已删除；仓库仅新增未跟踪 `verification/`；当前分支 `pr-cand-dd6b0c7`。
- 复跑：`node verification/e2e-scripts/delta15.mjs`（需先建实例、`seed15.mjs` 与 `radioinfo.mjs 14020`）。

## 7. 仍适用（上一轮记录、本 delta 未涉及）

ISSUE-15-3（表外频率 SPOT 全隐藏）、ISSUE-15-4（地图 spot 刷新滞后 10–15s）、ISSUE-15-5（前端 kHz 表比后端宽）与 CAND-2（大屏入口链无版本位）均维持原状，不影响本次发版验收。

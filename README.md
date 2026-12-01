# agy-autoresearch

Google Antigravity（agy）上的自主实验循环：提出想法 → 跑基准 → 指标变好就提交，变差就回退 → 重复。

功能和文件格式对齐 [pi-autoresearch](https://github.com/davebcn87/pi-autoresearch) v2.0.0（MIT，见 [NOTICE](NOTICE)）：同样的 `init_experiment` / `run_experiment` 参数、`.auto/` 目录、`METRIC` / `TIMING` 输出约定、keep/discard 规则、置信度算法、hooks 协议和 finalize 流程。已有的 pi-autoresearch 会话目录可以直接接着跑。

零运行时依赖，Node ≥22。

## 工具（MCP）

| 工具 | 作用 |
| --- | --- |
| `init_experiment` | 设定会话名、主指标、单位和方向，写入 `.auto/log.jsonl` 的配置头。再次调用会开一个新 segment，重置基线。 |
| `run_experiment` | 跑 `.auto/measure.sh`（存在时只允许它），基准通过后跑 `.auto/checks.sh`；解析 `METRIC`/`TIMING`；判定 keep / discard / crash / checks_failed；keep 时提交代码，其他情况回退代码；每次都单独提交 `.auto/`；触发 hooks。 |
| `autoresearch` | 循环控制，对应 pi 的 `/autoresearch` 子命令：`start`、`status`、`pause`、`resume`、`off`、`finalize`、`clear`、`export`、`summary`、`help`。 |

## Skills

- `autoresearch-create`：收集目标和指标，写 `.auto/prompt.md`、`measure.sh`、`checks.sh`，然后开始循环。
- `autoresearch-finalize`：把实验分支拆成若干互不重叠、可以独立评审的分支。
- `autoresearch-hooks`：编写 `.auto/hooks/before.sh` / `after.sh`，附 9 个示例脚本。

## 用法

在 agy 里直接说：

```text
autoresearch: optimize unit test runtime, monitor correctness
```

agent 会调用 `autoresearch` {action:"start"}，加载 `autoresearch-create` skill，立即 `init_experiment`，写好会话文件后开始循环。之后可以说"暂停"、"继续"、"看看进度"、"打开 dashboard"、"finalize"。

## 与 pi-autoresearch 的差异

agy 插件只有 MCP、skills、rules 和 hooks，没有斜杠命令、TUI 和会话内状态，所以下面几处换了实现方式：

| pi-autoresearch | agy-autoresearch |
| --- | --- |
| `/autoresearch <子命令>` | `autoresearch` 工具的 `action`；用户用自然语言说，agent 调用 |
| 编辑器上方的 widget、全屏 dashboard | `autoresearch` {action:"status"} 输出结果表；`export` 的浏览器 dashboard 保留 |
| Esc 中止当前运行并暂停 | 用户说"暂停"，agent 调用 `pause`，后台运行被终止，不记录 |
| 单次运行可以持续 600 秒 | agy 超过 180 秒会丢弃工具结果，所以每次实验都在后台 worker 进程里跑。工具最多等 140 秒，没跑完就返回"still running"，再用 `wait: true` 调用 `run_experiment` 会接着等同一次运行，不会重开 |
| hook 的 stdout 作为 steer 消息 | 追加到本次工具结果末尾（`── after hook ──` / `── before hook ──`） |
| 会话压缩时注入确定性摘要；`compactEvery`、`compactAtPercent`、`compactAtTokens` | agy 没有压缩钩子：新会话开始时由 SessionStart hook 注入同一份摘要，中途可用 `summary` 获取。这三个配置项不支持 |
| 激活/暂停状态存在 pi 会话里 | 存在 `~/.cache/agy-autoresearch/<工作目录哈希>/state.json`，不进 git |
| 自动续跑（`{ continue: true }`），200 轮或连续 20 次以上 discard/crash 时停止 | 由 agent 按 skill 中的 "LOOP FOREVER" 规则继续；同样的两个上限触发时自动暂停（200 轮按自上次启动/恢复以来的实验数计） |

`.auto/config.json` 支持 `workingDir` 和 `maxIterations`。

## 安装

```bash
node /path/to/agy-autoresearch/bin/agy-autoresearch.mjs install
```

复制到 `~/.gemini/config/plugins/agy-autoresearch`（遵循 `GEMINI_HOME`），有 `agy` 时执行 `agy plugin validate --strict` 和 `agy plugin enable`，再实际启动一次 MCP 服务和 SessionStart hook 做自检；失败会恢复旧版本。新开会话后生效。

## CLI

```bash
agy-autoresearch status [dir]      # 结果表
agy-autoresearch summary [dir]     # 完整会话摘要
agy-autoresearch export [dir]      # 在前台启动浏览器 dashboard
agy-autoresearch run <tool> '<json>'
```

## 安全

`run_experiment` 会执行 `.auto/measure.sh`、`.auto/checks.sh` 和 `.auto/hooks/` 下的脚本，并自动提交和回退代码。请在专用分支或 worktree 上、工作区干净时使用，并在每次会话前检查这些脚本。

## 测试

```bash
npm test                     # node --test（含 test/upstream：上游单元测试，经 shim 对照本移植）
bash test/finalize_test.sh   # 上游 finalize.sh 测试
```

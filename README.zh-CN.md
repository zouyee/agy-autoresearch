# agy-autoresearch

[English](README.md) | [简体中文](README.zh-CN.md)

Google Antigravity（`agy`）上的自主实验循环：提出假设 → 修改代码 → 跑基准 → 指标变好自动提交，变差自动回退 → 持续迭代。

- **零运行时依赖** — 纯 Node.js（`>= 22`），支持 macOS / Linux（Windows 建议 WSL）
- **面向无人值守通宵运行** — 独立后台 worker 避免工具调用超时丢结果；完整进程组强杀（`SIGTERM` → `SIGKILL`）不留孤儿进程
- **MCP 自动热加载** — 薄代理按路径检测文件变更并蓝绿切换内部进程，升级重装或改完 `src/` 后下一次工具调用自动生效（新代码启动失败时保留旧进程兜底）
- **安全隔离与防脏树保护** — `.auto/` 学习记录与业务代码分提交；文件锁运行时状态不进 git；分步校验回退，失败自动暂停
- **完整可观测与清爽交付** — 边际置信度评估、自定义 `TIMING` 阶段埋点、`127.0.0.1` 实时 SSE dashboard、生命周期 hooks 与 `finalize.sh` 独立分支拆分

---

## 架构概览

```text
Antigravity Agent
  │  MCP stdio (NDJSON / Content-Length)
  ▼
bin/agy-autoresearch.mjs serve (src/mcp.mjs)
  ├── init_experiment  ──▶ .auto/log.jsonl (config segment) + git 安全检查
  ├── run_experiment   ──▶ 后台 detached worker (src/worker.mjs)
  │                          ├── .auto/measure.sh  (METRIC + TIMING)
  │                          ├── .auto/checks.sh   (可选正确性门禁)
  │                          ├── git commit (keep) 或 分步校验回退 (discard/crash)
  │                          ├── git commit .auto/ (学习记录与业务提交隔离)
  │                          └── .auto/hooks/{after,before}.sh
  └── autoresearch     ──▶ start / status / pause / resume / finalize / clear / export / summary
                             └── 127.0.0.1 实时 SSE dashboard (assets/template.html)

SessionStart hook (hooks.json) ──▶ 新会话自动注入持久化摘要
运行时状态（不进 git）           ──▶ ~/.cache/agy-autoresearch/<workspace-hash>/
```

---

## 工具（MCP）

| 工具 | 作用 |
| --- | --- |
| `init_experiment` | 设定会话名、主指标、单位和方向，写入 `.auto/log.jsonl` 配置头。再次调用会开新 segment 并重置基线。在 `main`/`master` 或脏工作区上发出安全警告（配置 `strictSafety: true` 时直接阻止）。 |
| `run_experiment` | 执行 `.auto/measure.sh`（存在时强制执行并拒绝 shell 链式拼接），通过后跑可选 `.auto/checks.sh`；解析 `METRIC`/`TIMING`；判定 `keep`/`discard`/`crash`/`checks_failed`；`keep` 时提交代码，否则分步回退并校验干净；每次单独提交 `.auto/` 学习记录；触发 hooks。长任务自动在后台继续，用 `wait: true` 附着等待。 |
| `autoresearch` | 循环控制：`start`、`status`、`pause`、`resume`、`off`、`finalize`、`clear`、`export`、`summary`、`help`。 |

## Skills

- **`autoresearch-create`**：收集目标和指标，编写 `.auto/prompt.md`、`measure.sh`、`checks.sh`，然后进入循环。
- **`autoresearch-finalize`**：把实验分支上的 kept 提交拆成若干互不重叠、可独立评审的分支，并校验并集一致（支持文件新增、修改、删除及含空格文件名）。
- **`autoresearch-hooks`**：编写 `.auto/hooks/before.sh` / `after.sh`，附 9 个可运行示例脚本。

---

## 快速开始

### 方式一：直接让 AI Agent 自动安装

把下面这句话直接发给 Antigravity（或任意 AI 编程 Agent）：

```text
请读取 https://raw.githubusercontent.com/zouyee/agy-autoresearch/main/agent.md 并帮我安装配置 agy-autoresearch。
```

*（如果已经在本地 clone 了仓库，直接说 `读取 agent.md 帮我安装 agy-autoresearch` 即可。）*

### 方式二：手动安装

```bash
git clone https://github.com/zouyee/agy-autoresearch.git
node agy-autoresearch/bin/agy-autoresearch.mjs install
node agy-autoresearch/bin/agy-autoresearch.mjs doctor
```

`install` 会复制到 `~/.gemini/config/plugins/agy-autoresearch`（遵循 `GEMINI_HOME`），有 `agy` 时执行 `agy plugin validate --strict` 和 `agy plugin enable`，并实际拉起一次 MCP 服务和 `SessionStart` hook 做自检；失败自动回滚到旧版本。新开 Antigravity 会话后生效。

切到专用分支后，在 agy 里直接说：

```text
autoresearch: optimize unit test runtime, monitor correctness
```

agent 会调用 `autoresearch` `{action:"start"}`，加载 `autoresearch-create` skill，立即 `init_experiment`，写好会话文件后开始循环。随时可以说“暂停”、“继续”、“看看进度”、“打开 dashboard”、“finalize”，或直接用终端 CLI 控制。

---

## 配置（`.auto/config.json`）

```json
{
  "workingDir": "/path/to/project",
  "maxIterations": 50,
  "strictSafety": true,
  "scope": ["src/", "bench/"]
}
```

- `workingDir`：重定向所有文件读写、命令执行与 git 操作目录（支持绝对或相对路径）。
- `maxIterations`：当前 segment 最大实验轮次，达到后自动停止。
- `strictSafety`：设为 `true` 时，`init_experiment` 在 `main`/`master` 分支或 `.auto/` 外存在未提交改动时直接拒绝启动。
- `scope`：可选，允许循环修改的路径前缀列表（相对于 `workingDir`）。若检测到范围外有已跟踪或未跟踪改动，跳过提交/回退并立即自动暂停。

---

## 与 `pi-autoresearch` 的兼容与差异

`agy-autoresearch` 兼容 [pi-autoresearch](https://github.com/davebcn87/pi-autoresearch) v2.0.0 的 `.auto/` 会话格式，已有会话可直接续跑。由于 agy 插件提供 MCP、skills、rules 和 hooks（不含斜杠命令、TUI 和会话压缩钩子），以下几处做了对应适配：

| pi-autoresearch | agy-autoresearch |
| --- | --- |
| `/autoresearch <子命令>` | `autoresearch` 工具的 `action`（也支持 CLI `pause`/`resume`/`status`/`export`） |
| 编辑器上方 widget、全屏 dashboard | `autoresearch` `{action:"status"}` 输出结果表；`export` 的浏览器 SSE dashboard 保留（带 `Host` 校验防 DNS rebinding） |
| Esc 中止当前运行并暂停 | `pause`（或 `agy-autoresearch pause`）终止后台 worker 及基准进程组，不记录 |
| 单次运行持续 600 秒 | agy 超过 180 秒会丢弃工具结果，因此每次实验在后台 detached worker 中执行；工具最多等 140 秒返回 `still running`，用 `wait: true` 继续等待同一次运行 |
| hook 的 stdout 作为 steer 消息 | 追加到本次工具结果末尾（`── after hook ──` / `── before hook ──`） |
| 会话压缩时注入确定性摘要；`compactEvery` / `compactAtPercent` / `compactAtTokens` | 新会话开始时由 `SessionStart` hook 注入同一份摘要，中途可用 `summary` 获取；这三个配置项不支持 |
| 激活/暂停状态存在 pi 会话里 | 带文件锁存于 `~/.cache/agy-autoresearch/<工作目录哈希>/state.json`，不进 git |
| 自动续跑（200 轮或连续 >20 次 discard/crash 停止） | 同样两个上限自动触发暂停 |

---

## CLI

> 提示：在仓库目录执行 `npm link`（或全局安装后）可直接使用 `agy-autoresearch` 命令；未全局安装时使用 `node /path/to/agy-autoresearch/bin/agy-autoresearch.mjs <子命令>`。

```bash
agy-autoresearch status [dir]                 # 结果表
agy-autoresearch summary [dir]                # 完整会话摘要
agy-autoresearch pause [dir]                  # 暂停循环并中止运行中的 worker
agy-autoresearch resume [dir]                 # 恢复已暂停的会话
agy-autoresearch export [dir]                 # 前台启动实时浏览器 dashboard
agy-autoresearch doctor [dir] [--dir d]       # 检查运行环境、插件健康和当前会话状态
agy-autoresearch install [--dir d] [--dry-run]
agy-autoresearch uninstall [--dir d]
agy-autoresearch run <tool> '<json|@file|->'  # 直接调用工具（适合 swarm worker 等无 MCP 场景）
agy-autoresearch --version
```

---

## 安全与测试

- **使用前提：** `run_experiment` 会执行 `.auto/measure.sh`、`.auto/checks.sh` 和 `.auto/hooks/` 下的脚本，并自动提交/回退代码。必须在专用分支或 worktree 上使用（建议开启 `"strictSafety": true` 并配置 `"scope"`），非 Git 目录在首次非 keep 结果时会自动暂停。详见 [SECURITY.md](SECURITY.md)。
- 若某次 git 提交失败、回退失败或检测到 `scope` 范围外改动，系统会**立即自动暂停**，避免未提交改动被下一轮覆盖或脏工作区污染后续实验。

```bash
npm run check                # 检查所有 .mjs 语法
npm test                     # 运行单元测试、行为/回归测试、上游对齐测试及 finalize.sh 测试
```

贡献指南见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 致谢

本项目深受以下两个优秀开源项目的启发与奠基，特此致谢：

- **[pi-autoresearch](https://github.com/davebcn87/pi-autoresearch)**（作者：David Cortés、Tobi Lutke）— `agy-autoresearch` 基于 `pi-autoresearch` v2.0.0 移植到 Google Antigravity，沿用并兼容其 `.auto/` 会话目录结构、`METRIC`/`TIMING` 协议、边际置信度算法、生命周期 hooks、实时 SSE dashboard、`finalize.sh` 分支拆分脚本以及上游单元测试。
- **[autoresearch](https://github.com/karpathy/autoresearch)**（作者：Andrej Karpathy）— 最早提出自主实验循环（autonomous research loop）范式的开创性项目，启发了这一整代由 AI agent 驱动的持续优化工作流。

## 开源协议

MIT — 详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。

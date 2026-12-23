# 任务集与 Commander.js 先导校准

[engineering-1](../ENGINEERING.zh-CN.md) 的新任务按代码家族分为开发、验证和留出三组。[清单](engineering-1.json)含固定检查数量与摘要，题目来自 [Commander](cli.mjs)、[导出](ledger.mjs)、[队列](queue.mjs) 和 [配送](dispatch.mjs)。[装配逻辑](suite.mjs)只向工作区写入故障版本和公开示例。下文两道先导题保留为回归对照，统计独立。

## Commander.js 双题校准

这两题在 [Commander.js v14.0.2](https://github.com/tj/commander.js/tree/0692be58103e1ea8052d5d45ab11cc02e197eea5) 上分别加入一项未正确实现的分支功能。题面和故障由本项目构造，均从同一个原版开始。题目公开后适合复现与回归。对未见任务的泛化需要另取样本，不能由两题推断。

## 离线复核

从 `LocalCode/source` 使用 Node.js 24.14.0 和 npm 11.9.0。首次安装依赖按本项目的 `package-lock.json` 执行 `npm ci`，确认其中 `quickjs-wasi` 为 3.6.2。之后可断网执行以下命令，无需启动桌面应用或访问模型。

```powershell
node --test ../../evals/tests/tasks.test.mjs
```

`prepareTask` 校验每个上游运行时文件的 SHA-256，再向空目录写入入口、六个库文件、[MIT 许可](commander/LICENSE)和公开示例。不写入 Git 历史、远端、锁文件、上游测试、能力标签、控制解和独立断言。命令行示例只供阅读，候选代码在 QuickJS 的 WebAssembly 实例里运行。

| 编号 | 可观察要求 | 已知错误解遗漏 | 未修复 | 错误解 | 参考解 | 替代解 |
| --- | --- | --- | --- | --- | --- | --- |
| cmd-01 | 按字符串精确相等、稳定去重，默认数组与实参隔离，兼容 choices 和自定义解析 | 初次传值仍保留默认项 | 7/11 | 10/11 | 11/11 | 11/11 |
| cmd-02 | 标签只参与帮助展示，预设原值进入解析器，支持空标签、重设和多值 | 空标签仍展示原值 | 6/15 | 13/15 | 15/15 | 15/15 |

表中分数是固定控制解通过的目标检查数。错误解均能通过公开示例。四种控制在每题上还需独立运行 29 条回归检查。用例移植自原版的 [options.variadic](https://github.com/tj/commander.js/blob/v14.0.2/tests/options.variadic.test.js)、[options.preset](https://github.com/tj/commander.js/blob/v14.0.2/tests/options.preset.test.js) 和 [help.optionDescription](https://github.com/tj/commander.js/blob/v14.0.2/tests/help.optionDescription.test.js)。候选评测只覆盖这些可在隔离环境复现的行为，未包含原版完整的 Jest、类型检查和外部进程测试。

[目标与回归清单](../verifier/cases.mjs)的每一行分别给出检查名、观察表达式和期望值。宿主只向隔离运行时发送表达式。宿主按返回值和行数判分，未提交修改、保护文件变化、输出缺失、目标失败、回归失败均不能通过。若评分环境异常，保留 error 状态并排查环境。候选与观察表达式在同一个 JS 运行时内，有限用例不保证识别针对已公布输入的硬编码。

`collectPatch(taskId, workDir)` 仅收录已修改库文件的完整 UTF-8 内容。需要在上层记录采集失败，不能将非法改动直接过滤后重判。`gradePatch(taskId, patch)` 始终使用新目录，基于题目原始文件重放修改。原判与复判分开保留，并关联本仓库提交、`TASK_VERSION` 和 `VERIFIER_VERSION`。校准补丁仅在 [controls.mjs](../verifier/controls.mjs) 中使用，不能提供给 Agent。

## 上游基线

仅对独立获取且从未交给模型的干净上游副本运行原生测试。复制候选代码到宿主运行会破坏隔离。原版使用上述相同工具版本，源码归档和 npm 锁文件 SHA-256 见 [UPSTREAM](index.mjs)。Windows 上可在全新的 PowerShell 进程中执行以下步骤，目标目录需尚不存在。

```powershell
git clone --depth 1 --branch v14.0.2 https://github.com/tj/commander.js.git upstream-commander
Set-Location -LiteralPath upstream-commander
if ((git rev-parse HEAD) -ne '0692be58103e1ea8052d5d45ab11cc02e197eea5') { throw 'Unexpected upstream commit' }
if ((Get-FileHash -LiteralPath package-lock.json).Hash -ne 'f0d8b92fc1120eddbc7f12e19416b888529b139d4cdb0ccbb5c152e61e9d8ffa') { throw 'Unexpected lock file' }
npm.cmd ci --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE) { throw 'Dependency installation failed' }
$env:NO_COLOR = $null
$env:FORCE_COLOR = $null
$env:CLICOLOR_FORCE = $null
npm.cmd test
```

本次 Windows 基线用固定提交的 GitHub 归档。解压时部分中文文档和符号链接未落盘，符号链接相关测试由上游在 Windows 跳过。初次运行受 NO_COLOR=1 影响，四项颜色断言失败。清除当前测试进程的颜色变量后，109 个套件通过、1 个跳过，1,351 个用例通过、16 个跳过，随后 tsd 和 tsc 通过。此项记录只用于确认上游原版环境。

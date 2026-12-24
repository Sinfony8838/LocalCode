# LocalCode 的委派实验

**当前版本**　从 [engineering-1 复现指南](ENGINEERING.zh-CN.md) 开始。新套件含 12 题、45 格脚本联调与按题配对报告，和下面两道先导回归题分开。首轮真实试跑已结束，无新增付费运行。

**同一个问题交给只读子代理调查，能否换来正确修复？** 先导实验使用两道从 Commander.js 源码构造的任务。旧版 `benchmarks/` 的题目、判分和分数均未进入这套实验。

[题目与评分校准](tasks/README.md) · [离线结果与演示](../docs/AGENT_INTERVIEW.zh-CN.md) · [SWE-bench 独立对照](public/README.md)

[旧题退役清单](RETIREMENT.zh-CN.md) · [检索对照](RETRIEVAL.zh-CN.md) · [工具恢复对照](RECOVERY.zh-CN.md) · [调度演示](DISPATCH.zh-CN.md)

[公开源码复验](RETRIEVAL-EXTERNAL.zh-CN.md) · [中断续做演示](LEDGER-RESUME.zh-CN.md)

## 从源码复现

在 Windows PowerShell 中进入 `LocalCode/source`，使用 Node 24.14.0、npm 11.9.0、Python 3.12。已有依赖和最新构建可跳过前两条。`python` 未加入 PATH 时，将 `$env:PYTHON` 指向解释器完整路径，用 `& $env:PYTHON` 调用 Python。应用运行无需安装 Python。

```powershell
npm.cmd ci
npm.cmd run build
node --test "../../evals/tests/*.test.mjs"
python -B -m unittest discover -s ../../evals/analysis
node ../../evals/runner/pilot.mjs --offline
$run = Get-ChildItem ../../evals/evidence -Directory -Filter 'offline-*' | Sort-Object Name | Select-Object -Last 1
node ../../evals/runner/pilot.mjs --regrade $run.FullName
python -B ../../evals/analysis/report.py $run.FullName
```

检查每一步的退出码。离线流程用模拟流式响应驱动编译后的 `dist/worker.mjs`，实际创建工作区并调用文件工具。第一题故意注入只通过部分测试的解，第二题注入参考解。B、C 同时收到两次相同的调查意图。六格预期由[驱动程序](runner/pilot.mjs)自动检查，CI 全程无需模型凭据。脚本中的请求、用量和耗时只用于联调。

## 对照设计

| 组别 | 主代理能否委派 | 程序行为 |
| --- | --- | --- |
| A · solo | 否 | 不提供 `explore_codebase`，执行入口再次拦截 |
| B · native | 是，模型决定 | 沿用默认探索逻辑，观察申请、实际启动和工具开销 |
| C · gated | 是，模型申请 | 预算不足、问题为空或无新证据的重复请求会被拒绝。只采纳有可核验行号引用的子代理结果 |

[调度规则](../LocalCode/source/src/agent/delegation.ts)用规范化问题、范围和同一范围内新增或变化的非空源码行去重。子代理只读、不能再委派，最多用 6 次工具、45 秒。C 启动前还要留 2 次工具机会给主代理。引用核验要求子代理确实看到过该行、路径在范围内且内容未变化。它不能证明解释正确，也不会识别所有语义近似的问题。桌面端保持 B，可在启动应用前设置进程环境变量 `LOCALCODE_DELEGATION_POLICY=gated` 或 `solo` 做本地对照。

六次固定顺序为 01A、02B、01C、02A、01B、02C。每格独立工作区、内存会话、工具上限 36 次（含主子）、引擎限时 360 秒、上下文配置 65,536、单次输出最多 4,096 tokens、关闭思考、温度 0.2。三组共用读写、搜索和大纲工具。禁用终端、网页、技能及外部文件。子进程只拿到本机网关临时凭据。候选补丁只允许修改既有 `lib/*.js`。评分时在干净目录重建，使用 QuickJS/WASM 限制宿主访问、内存和时间。运行时只支持题目所需的 Node 行为子集。

[独立评分](verifier/index.mjs)要求有有效改动，且目标与回归断言全部满足。引擎停止状态、评分器异常、任务成败分列。每个结果关联任务版本、判分版本、Git 提交、worker 摘要、补丁摘要和脱敏轨迹。原始产物仅存本机 `evals/evidence/`，禁止上传整个目录。复判检查补丁摘要后生成新的 `regrade-*.json`，保留原判。报告工具核对请求账本后生成 `report.md`、`report.csv` 和 `report.json`。

## 历史 DeepSeek 试跑协议（已结束，禁止复用该批预算）

仅在有可用额度且已复核模型与费用后执行。密钥用本机 `DEEPSEEK_API_KEY` 环境变量提供，避免写入脚本、命令参数、日志或 Git。直接访问 `api.deepseek.com`，不跟随重定向。`--preflight` 仅查询[模型列表](https://api-docs.deepseek.com/zh-cn/api/list-models/)，无法证明余额足够或确认别名背后的精确版本。2026-12-22 核对的[官方定价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)中 `deepseek-flash` 对应 V4.1-Flash-1214。若别名指向或价格变化，先停止并复核方案。

```powershell
node ../../evals/runner/pilot.mjs --preflight
```

**下一条命令会实际计费。** 仅为这批六格运行一次。中断后先核对原目录和账单。即使只有部分结果也可单独生成报告。

```powershell
node ../../evals/runner/pilot.mjs --live-12-cny
python -B ../../evals/analysis/report.py ../../evals/evidence/pilot-v1
node ../../evals/runner/pilot.mjs --regrade ../../evals/evidence/pilot-v1
```

- 每格本地上限 2 元，六格合计 12 元。网关在每次出站前按请求 UTF-8 字节加模板余量、最大输出与高峰单价预留。缓存未命中、命中、输出的单价分别按 2、0.04、8 元/百万 tokens 估算。返回后用 [usage 字段](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/)重新计算，缺失回执、429 或断流保留预留额。主子请求、压缩与重试共享账本。该限额依赖计价和输入估算，实扣以服务商账单为准。
- 付费路径固定。已完成格保留，创建过但缺失结果的目录会阻止重跑，基础设施错误会停止后续执行。切勿清空目录、换工作副本或并发启动来重复试跑。主机上的其他 API 调用不会计入这份账本。
- 仅当流式传输中断、原判和账本均已写入时，可在排查原因后运行 `node ../../evals/runner/pilot.mjs --review-transport` 离线复核。先核对已执行的连续记录、用量预留和补丁摘要。确认预算仍覆盖剩余任务后，用 `node ../../evals/runner/pilot.mjs --continue-12-cny <复核摘要>` 继续尚未开始的任务。后者会计费。续跑校验原模型、工作程序、题目、价格和源代码变动，将修复版本和原结果摘要写入独立的 `continuation-*.json`。原异常和未结算金额始终保留，不能把这次结果当成完整配对。
- 按题比较 A/B 的开放委派效果、B/C 的审核效果。未触发时只能讨论触发情况。每成功任务费用为该组含失败尝试的全部可核实费用除以成功数，计量不完整或分母为零时不计算。六格各一次不能证明通用提升。扩样需另选未参与调优的任务，分别报告单次成功、重复全部成功和至少一次成功。

## 方法依据

[Anthropic 的 Agent 评测实践](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)区分最终结果与过程记录。[OpenAI 对代码评测噪声的分析](https://openai.com/index/separating-signal-from-noise-coding-evaluations/)提示用错误解和不同正确解交叉验证评分器。[Terminal-Bench 的复判实践](https://www.tbench.ai/news/terminal-bench-4-1)支持在不重新推理的情况下检查评分变动。本项目保留补丁并分开标注原判和复判。

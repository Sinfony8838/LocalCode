# 主模型没有申请委派时，系统会启动调查吗？

在 [ledger-03](tasks/ledger.mjs) 中，外部导出要隐藏机构名和内部标签。[演示脚本](runner/dispatch-demo.mjs)让主 Agent 只读入口 `index.js`，不调用 `explore_codebase`。入口展示导出顺序，两个具体规则还要到下游模块核对。通过这一刻的请求、工具事件和回执，可以分别检验系统是否启动了子任务、引用是否到达主 Agent，以及请求是否真的重叠。

## 复现

在 `LocalCode/source` 安装锁定依赖后，用 Node 24 执行。已有对应构建时可跳过第一行。

```powershell
npm.cmd run build
node ../../evals/runner/dispatch-demo.mjs --offline
node --test ../../evals/tests/dispatch-demo.test.mjs
```

演示命令在 `evals/evidence/dispatch-*` 新建本地目录。打开 `summary.json` 看五组对照，再核查每组的 `result.json`。测试命令在临时目录重新运行五组，并按原评分器独立复判每一份补丁。两个入口均使用模拟回复，无需外部模型或密钥。

1. 先比 Off 和旧 C。Off 不提供委派工具，旧 C 可以审核模型申请。本例主 Agent 没有申请，两者都应零启动。
2. 比较旧 C 与串行 Auto（High）。只在真正收到子请求时，模拟服务才根据子问题选择读取 `lib/presentation.js` 或 `lib/labels.js`。只有工具回执包含正确的原始源码行，服务才会引用 `lib/presentation.js:3` 或 `lib/labels.js:1`。引擎再次核查文件与行，主 Agent 写入前应已看到两条引用。
3. 比较串行和并行 Auto（High）。两者共用一组子问题、输入和回复，区别在于请求调度器能否同时放行两路同任务的只读子请求。Ultra 的两路子提示另含独立核查要求。该脚本给它相同证据，无法证明它能发现更多遗漏。

## 一次离线验收

2026-12-24，Windows，worker SHA-256 为 `4962e3104443bac29593261a7ee6ad3e744a7f5d7085f403e233870d6d369103`。这是开发期间的一次本地构建。每次子请求固定模拟 250 毫秒的服务时间，离线请求间隔设为 0 毫秒。

| 档位或对照 | 模型申请 | 系统启动 | 核实引用 | 模拟请求 | 累计排队 ms | 请求重叠 ms | 整轮耗时 ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| Off | 0 | 0 | 0 | 4 | 0.6 | 0 | 7457 |
| 旧 C | 0 | 0 | 0 | 4 | 0.4 | 0 | 7443 |
| Auto（High）串行 | 0 | 2 | 2 | 8 | 800.8 | 0 | 9093 |
| Auto（High）并行 | 0 | 2 | 2 | 8 | 0.5 | 511.7 | 9029 |
| Ultra | 0 | 2 | 2 | 8 | 0.3 | 497.3 | 9232 |

所有 32 次模拟请求均有用量回执。每组主 Agent 都按脚本写入同一份参考补丁，6 项目标与 6 项回归检查均通过。这个结果只验证执行链路，不能用作真实模型成功率或收益估计。

## 如何核对

- `metrics.modelRequests` 统计模型的委派申请，`systemProposals` 与 `systemStarts` 分别统计系统提议和真实启动。启动与完成必须按 `delegationId` 配对。子任务只允许读取，不能拿到写入或递归委派工具。
- `observed.read`、`cited`、`delivered` 分别记录调查目标、子回复实际引用、主 Agent 首次写入前可见的引用。另看 `trace` 中的 `delegation_end`，确认引擎核实了每一条引用。来源核实不代表对代码的解释正确。
- `queuedMs` 累加每次请求等待放行的时间。`overlapMs` 只统计网关同时服务至少两条真实模拟请求的时段。`durationMs` 包括启动 worker、工具执行和调度，不含外部补丁判分。此次 Auto 请求有重叠，但整轮耗时只相差 64 毫秒。单次运行受主机负载影响，无法推断日用版提速。
- `failures` 保留模式、调用、证据、并发、回执或补丁不符合预期的项目。缺失回执、重复目标、未核实引用、未交付给主 Agent 的证据、串行出现重叠或并行没有重叠都会导致验收失败。

本演示使用已公开的开发题、相同工具预算与脚本回复。Auto 和 High 共用一个档位，串行只用于隔离并发因素。原 [45 格工程矩阵](ENGINEERING.zh-CN.md)、[同轮故障对照](RECOVERY.zh-CN.md)、[重启续做验收](../LocalCode/source/scripts/acceptance-recovery.mjs) 各自单列。尚未开展这两档的真实模型实验。

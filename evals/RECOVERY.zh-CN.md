# 同一轮内的工具错误恢复

开发题 [ledger-03](tasks/ledger.mjs) 要求对外导出隐藏机构名和内部标签。这个对照把两个问题分开观测。工具出错后，下一次请求里是否真的出现了相关源码？提交的补丁能否保留空别名、大小写过滤和内部视图等行为？

## 运行

在 `LocalCode/source` 安装锁定依赖后，用 Node 24 运行下列命令。已有对应源码构建时可跳过第一行。

```powershell
npm.cmd run build
node --test ../../evals/tests/recovery-probe.test.mjs
node ../../evals/runner/recovery-probe.mjs --offline
```

每次运行在 `evals/evidence/recovery-*` 新建目录。分别查看 `control/result.json` 和 `fault/result.json` 的 `recovery`、`grade` 与 `trace`。补丁和任务工作树只在本地保存。两组都使用真实 worker、同一开发题快照、同一评分规则、仅主 Agent 和 36 次工具额度。该入口只接受 `--offline`，无需凭据。

## 干预与计量

[干预器](runner/recovery-probe.mjs) 只在第一次响应中发出一次搜索。在 `lib` 查找 `(row` 并保留一行上下文。对照组按字面匹配，故障组打开 `isRegex`，未闭合的括号会触发 `invalid_regex`。两组初始请求的其余参数相同。第一步占用工具额度。

之后，干预器把网关收到的请求原样交给独立回调。回调可以换工具、重试、直接编辑或停止。默认离线回调在看到正则参数提示时改用字面匹配，然后读标签文件并写入预置的参考解。[反例测试](tests/recovery-probe.test.mjs) 改用其他回调，检查立即停止、重复错误和错误补丁是否被保留。

| 字段 | 判定方法 |
|---|---|
| `confirmed`、`aligned` | 首次搜索实际产生了预期结果，且后续请求中的工具回执能逐项对齐到主 Agent 的结束事件。任一为假时，保留记录，排除对步数的解释。 |
| `evidenceAt` | 从首次搜索记为第 0 步，之后每完成一次工具调用加 1，包括失败。只认成功搜索或文件读取回执中完整可见的 `lib/presentation.js:3` 与 `lib/labels.js:1` 原始源码行。按文件、行号和内容核对。 |
| `firstEvidence`、`bothEvidence` | 第一次看见任一行、看齐两行时各用了几步。未观察到时为 `null`。一条成功但无关的搜索、仅出现文件名或模型自己生成补丁都不会计为取证。 |
| `repeatedErrors`、`furtherInvalidRegex` | 分别统计首步后被工具标为重复的失败，以及后续无效正则次数。两者可以重合，不相加。 |
| `status`、`grade` | 分开报告 worker 终态和[独立判分](verifier/index.mjs)。完成对话仍可能没有补丁、未通过目标检查或破坏原行为。 |

## 离线验收记录

2026-12-24 在 Windows 上使用 0.2.15 的 worker `a53074131bc5ca1f3e691af69f4116cfa81ad69421bc5e05973cdfc0fd75f1de`。两组参考补丁摘要相同，各通过 6 项目标与 6 项回归检查。下表后两行来自测试中的负例。

| 脚本条件 | 首处证据 | 两处证据 | 重复失败 | 补丁结果 |
|---|---:|---:|---:|---|
| 字面匹配 | 0 | 1 | 0 | 通过 |
| 首步正则出错，脚本纠正 | 1 | 2 | 0 | 通过 |
| 出错后立即停止 | 未见 | 未见 | 0 | 无补丁 |
| 原样重试，仅看机构名实现，提交边界错误解 | 2 | 未见 | 1 | 空别名、混合大小写两项失败 |

这些结果只验收干预、证据识别和判分链路。样例已公开，工具选择和补丁来自脚本。模拟回执中的 token 与费用不能当作实际用量。源码行可见也不能证明模型已正确理解。没有执行付费实验，不能据此估计模型自主恢复率。重启后的权限复查、用户确认与重复写入保护由[桌面恢复验收](../LocalCode/source/scripts/acceptance-recovery.mjs)单独检查。

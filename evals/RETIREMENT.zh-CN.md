# 旧题退役与回归迁移

旧报告只作历史记录。可在 [0.2.15 的清单](https://github.com/Sinfony8838/LocalCode/tree/a60e25b/benchmarks) 复核每个文件。R2 的提示暴露定位线索。R3 将禁止覆盖的检查权重设为零，评分器用得分等于权重判通过，导致失败也能显示为通过。没有用新评分器重写历史成绩。

| 从公开树移除 | 处理依据与替代检查 |
| --- | --- |
| five-task T1–T5、interview A1–A5、hard H1–H4 | 14 道公开练习与其示范答案不再当作未见样本。保留安装、便携包、命令和桌面测试。 |
| repo-eval R1–R3 | 多段编辑失败、重试和跨会话冲突移入 [产品测试](../LocalCode/source/tests/workspace.test.ts)。逐字节核对 BOM、混合换行与空白，检查撤销及通知。此测试只覆盖交错写入。 |
| run.mjs、localcode-runner.mjs、lib、说明及题目附件 | 共退役 207 个受版本控制的公开文件。另移除强制四层 17 题的 scripts/tests/benchmark-banks.test.mjs 和 6 个专属日志哈希例外。 |
| 保留项 | 私有目录的占位符、忽略规则与发布拦截，历史发布记录、先导题 cmd-01/02 及原有失败记录。 |

在 LocalCode/source 下运行 `npm.cmd test -- tests/workspace.test.ts`。仓库根运行 `node --test "evals/tests/*.test.mjs"` 与 `python -B -m unittest discover -s evals/analysis`，覆盖漏格、判分异常、局部正确的错误补丁、受保护文件与回归退化。按[工程复现说明](ENGINEERING.zh-CN.md)重新生成并复判独立矩阵。已见题、脚本回放、真实调用和公开基准分别报告。

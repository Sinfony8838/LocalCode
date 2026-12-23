# LocalCode · 从一次错误修复讲到 Agent 可靠性

**0.2.15 的演示切入点**　任务结束，界面显示完成，公开示例也通过了。为什么还要独立判分？如果修改已写进磁盘，应用却在保存回执前退出，下一次如何判断该不该再写？这两个问题可以用同一套文件工作区讲清楚。

[新矩阵、设计与预算](../evals/ENGINEERING.zh-CN.md) · [先导复现](../evals/README.md) · [题面与控制解](../evals/tasks/README.md) · [重启验收脚本](../LocalCode/source/scripts/acceptance-recovery.mjs)

## 按岗位选择演示

以下为岗位样本，用于对应能力要求。招聘状态、毕业时间和具体语言要求请以投递时的职位原文为准。

| 方向 | 参考岗位 | 面试时打开什么 |
| --- | --- | --- |
| 开发 · 实习 | [阿里千问办公应用开发，转载](https://offerseek.ai/jobs/366541) | [策略测试](../LocalCode/source/tests/delegation.test.ts)，演示重复申请、证据变化和额度不足 |
| 开发 · 校招 | [字节抖音 Agent 开发](https://careers.larksuite.com/campus/position/7668156130133199109/detail) · [阿里客户端 AI 研发](https://campus-talent.alibaba.com/campus/position/199911240001) | [引擎](../LocalCode/source/src/agent/engine.ts)与[写入记录](../LocalCode/source/src/core/workspace.ts)，解释主子预算、并发启动与恢复权限 |
| 评测 · 实习 | [字节 TikTok 研发自动化](https://careers.larksuite.com/campus/position/7701273587465914629/detail) · [千问办公评测，转载](https://offerseek.ai/jobs/387545) | [控制解](../evals/verifier/controls.mjs)和[断言](../evals/verifier/cases.mjs)，解释公开示例为何漏判 |
| 评测 · 校招 | [字节 AI Platform 数据与评测](https://careers.larksuite.com/campus/position/7667950077989980469/detail) | [任务驱动](../evals/runner/pilot.mjs)与[Python 汇总](../evals/analysis/report.py)，演示失败样本保留和离线复判 |

### 2026-12-23 补充的岗位与研究依据

[字节全球电商 2027 实习](https://joinbytedance.com/search/7686119680478644485)涉及运行循环、上下文压缩、工具编排与回放。[字节西雅图评测应届岗](https://joinbytedance.com/search/7672391016194066693)重视自动判分、轨迹和可靠性。[阿里通义 DeepResearch 研究实习](https://github.com/Alibaba-NLP/DeepResearch#-talent-recruitment)列出检索与多智能体方向。[腾讯伦敦评测实习](https://tencent.wd1.myworkdayjobs.com/en-US/Tencent_Careers/job/Agent-Evaluation-Intern_R107491-1)与[新加坡编程模型研究实习](https://tencent.wd1.myworkdayjobs.com/Tencent_Careers/job/Singapore-CapitaSky/Research-Intern---Coding-LLMs_R107653-1)可用于对照工具错误恢复、数据质量与仓库任务。海外岗位仅作工程方向参考，未核实当前申请窗口。项目未训练强化学习策略。

|证据|在 LocalCode 中如何取舍|
|---|---|
|[SWE-bench 官方 FAQ](https://www.swebench.com/SWE-bench/faq/) 与 [Verified 审计](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/)|固定提交、独立运行编号，审查误收与误拒。公开控制题和自研留出分列|
|[Terminal-Bench 复判](https://www.tbench.ai/news/terminal-bench-4-1) 与 [Harbor 任务规范](https://docs.harborframework.com/tasks/overview)|保存补丁，隔离环境与判分。原判不可变，缺件须显式失败|
|[AgentBench](https://arxiv.org/abs/2308.03688)、[BFCL](https://gorilla.cs.berkeley.edu/leaderboard.html) 与 [百炼轨迹字段](https://help.aliyun.com/zh/model-studio/agenteval-evaluation-set-trajectory-data)|多轮状态、无效参数、空结果和错误恢复单独验收。用枚举和计数诊断，避免将模型回复或隐含推理写入评测日志|
|[多智能体受控实验](https://arxiv.org/abs/2512.08296) 与 [基础设施噪声](https://www.anthropic.com/research/infrastructure-noise)|关注问题能否拆解、主子总预算和环境差异。模型发起，程序审核。没有自然调用就不估算委派收益|
|[长程任务工程实践](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) 与 [METR 时间跨度](https://metr.org/time-horizons/)|把依赖压缩的多轮执行、写入回执和重启恢复分开测试。机器耗时不能换算成人类专家工作时长|

## 三分钟演示

1. **第一分钟，先看错误解。** 在 `LocalCode/source` 按[复现步骤](../evals/README.md)生成离线报告。打开 `cmd-01` 的 `default-overridden`。输入 `A a A` 时只改为精确去重就能通过公开样例。若默认数组中已有元素，首个实参应替换默认值，错误解却保留了它。说明为何需要输入边界和反例。
2. **第二分钟，打开 C 组的 `result.json`。** 第一次 `delegation_decision` 为 `new_question`，只读子代理读取文件，返回的行号经内容摘要核对后标记为 `verified`。相同范围与问题再次出现且没有新证据，记录为 `duplicate`。比较 B 组的第二次启动。引用来源能核验，推断是否正确还要靠行为测试。
3. **第三分钟，演示恢复。** 运行下方命令，或提前生成报告。应用中断后保持暂停，点击“核验并继续”。展示已替换的文件只出现一次新增文本，随后撤销能回到原文。切换到用户已修改的案例，展示暂停原因和未被覆盖的内容。

```powershell
# 在 LocalCode/source 下，使用独立的测试目录与模拟服务
npm.cmd run build
node scripts/acceptance-recovery.mjs
# 已完成本地打包时可运行
node scripts/acceptance-recovery.mjs "../app/releases/0.2.15/LocalCode-win32-x64/LocalCode.exe"
```

## 实验记录和证据边界

**脚本联调 · commander-1 / commander-grader-1**　以下是预置模型响应、真实引擎和真实文件操作的六次对照。第一次故意提供不完整解，第二道题提供参考解。复判时重新创建干净目录，6 份补丁的判分与原判一致。下表不能用于比较真实模型的成功率、速度或费用。

| 任务 | 组 | 申请 / 启动 / 拒绝 | 主 / 子工具调用 | 目标 | 回归 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| 去重 | A | 0 / 0 / 0 | 1 / 0 | 10/11 | 29/29 | 默认值未被替换 |
| 去重 | B | 2 / 2 / 0 | 3 / 2 | 10/11 | 29/29 | 同上 |
| 去重 | C | 2 / 1 / 1 | 3 / 1 | 10/11 | 29/29 | 同上 |
| 预设标签 | A | 0 / 0 / 0 | 3 / 0 | 15/15 | 29/29 | 通过 |
| 预设标签 | B | 2 / 2 / 0 | 5 / 2 | 15/15 | 29/29 | 通过 |
| 预设标签 | C | 2 / 1 / 1 | 5 / 1 | 15/15 | 29/29 | 通过 |

**恢复验收 · 0.2.13**　源码与 Windows 打包版分别通过下列相同场景。一次真实 Electron 进程中断，其余故障通过生产 Store、独立写入进程或预置未完成记录构造，再启动真实应用。模拟服务不调用付费模型。

| 类别 | 源码 / 打包版 | 验收依据 |
| --- | --- | --- |
| 可续做 | 3/3 · 3/3 | 实际中断重启、替换前中断、替换后丢回执。终态正确，未重复写入，撤销有效 |
| 应暂停 | 3/3 · 3/3 | 外部修改、旧记录不足、命令结果未知。保留文件，未发模型请求 |
| 正常对照 | 1/1 · 1/1 | 同一文件工具正常写入 |

**边界**　逐操作凭据记录会话、轮次、工具、工作区身份和前后摘要，撤销仍基于原有修改记录。进入替换阶段后若看到旧内容，无法判断是否被人主动还原，系统暂停。补写范围限项目内文件，重启不恢复旧审批。重复写入保护针对同一文件和相同参数，无法识别所有语义等价的操作。并发点击只能启动一个新轮次。

**首轮真实试跑**　2026-12-23，DeepSeek Flash 两题三组共六格。cmd-01 无有效改动，三次分别出现传输中断、两次无效参数导致停止和工具额度用尽。cmd-02 三份补丁均通过。6 份产物复判一致，允许委派的 4 次均未申请。旧日志无法确定搜索报错原因。没有真实的重复试验，不能宣称稳定性或策略提升。[SWE-bench Multilingual](../evals/public/README.md) 仅核验了数据，未运行官方容器。

**新版本现场演示**　在源码目录执行 `node ../../evals/runner/diagnostics.mjs`。第一组模拟响应从错误参数和无效正则开始，经过正常空结果、越界拒绝、重复失败，最后成功在单文件定位符号。第二组连续两次参数不合规，终态应为 failed。再打开 [队列任务](../evals/tasks/queue.mjs) 的投递例子，解释为什么分隔符拼接二元以上的键会误删不同投递。对比验证集两轮模拟结果，第一轮注入参考解，第二轮注入错误解，正好用来核对两种 k 指标。

## 简历写法

按实际参与和能现场解释的范围选用。以下数字都来自工程验收。

**开发方向**

- 实习版　基于 TypeScript 和 Electron 实现可选的只读子代理审核策略，按剩余工具预算和新增证据判断是否启动，核验返回的文件引用，覆盖重复调查、超时和无效引用。
- 校招版　为桌面 Coding Agent 实现逐操作写入记录与用户触发的中断恢复，结合文件状态、工作区权限和剩余预算决定跳过、补写或暂停。源码和打包版各通过 3 个续做场景、3 个保护性暂停场景及 1 个正常对照。

**评测方向**

- 实习版　设计 12 道代码任务，覆盖固定上游版本和三个原创项目，用未修复、遗漏边界、参考和等价实现校准判分。12 份通过公开示例的错误解均被独立检查拦截。
- 校招版　搭建 Node.js worker、QuickJS/WASM 隔离判分和 Python 统计流水线，在 45 格脚本联调中验证产物复判。首轮 6 次真实模型尝试单列，追踪 1 次传输中断和 4 次允许委派却零申请的负结果。

### 面试追问

**实习**

- 没有报错的工具调用是否选对了工具？举一次无匹配的正常搜索和一次参数拒绝，说明需要什么额外标注。
- 为什么公开示例通过仍不能接受补丁？现场构造一个带冒号的投递键碰撞。
- 子代理返回正确文件名能证明解决问题吗？演示行号从未出现、行内容变化和错误推论的区别。
- 为什么首轮的 6/6 复判不能写作模型通过率？指出未修改产物同样可以复判一致。

**校招**

- 如何避免把费用或工具额度留给子代理后导致主代理无法写入？说明共享额度、保留量和同构建配对。
- 控制题可能漏测哪些解？讨论等价实现、过窄测试、公开污染、相近任务拆分与未参与调优的边界。
- 假如写入成功但回执丢失，外部又修改文件，应如何继续？解释冲突暂停、权限重验和不可重复执行的命令。
- 样本少、账本缺失或网关升级时怎么办？解释计划分母、有效配对数、未知成本和补做新批次的条件。

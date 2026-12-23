# SWE-bench Multilingual 的两道 JavaScript 对照题

这两题用来检查评分环境。每题运行原始提交和参考补丁，检查同一批测试能否辨别两者。整个流程无需模型或 API 密钥，结果与 LocalCode 三组试跑分开记录。

**2026-12-23 复核状态**　已核实数据文件、两道题的提交号、补丁摘要和评分参数。三项离线测试通过。本机检测到 Docker Desktop，Linux 引擎未运行，未拉取镜像、启动容器或执行官方测试。下表为题目定义的测试数，不能据此计算通过率。

| 任务 ID | 原始提交 | 目标测试 FAIL_TO_PASS | 回归测试 PASS_TO_PASS |
| --- | --- | ---: | ---: |
| `immutable-js__immutable-js-2005` | `77434b3cbbc8ee21206f4cc6965e1c9b09cc92b6` | 2 | 20 |
| `immutable-js__immutable-js-2006` | `493afba6ec17d9c999dc5a15ac80c71c6bdba1c3` | 1 | 22 |

## 样本和版本

[官方语言分布](https://www.swebench.com/multilingual.html)中 JavaScript/TypeScript 有 4 个仓库、27 道题。选取题量最小的仓库 `immutable-js/immutable-js` 的全部 2 道题，以限制容器开销。这一小样本只覆盖一个项目。

- 使用 [Hugging Face 数据集](https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual/tree/846e647b9f33c0b51b739d005d13d85493c9af09) 的 test 分区，版本为 `846e647b9f33c0b51b739d005d13d85493c9af09`。数据卡标注 MIT，[Immutable.js](https://github.com/immutable-js/immutable-js/blob/main/LICENSE) 采用 MIT。仓库只保存适配器和校验值。数据集包含参考答案和测试，存于 Git 忽略的 `evals/public/cache/`，不可放进 Agent 工作区。
- [multilingual.py](multilingual.py) 锁定 Parquet 文件与每条参考补丁的 SHA-256。脚本使用 2026-12-22 查询的官方 [2005 镜像](https://hub.docker.com/r/swebench/sweb.eval.x86_64.immutable-js_1776_immutable-js-2005/tags) 和 [2006 镜像](https://hub.docker.com/r/swebench/sweb.eval.x86_64.immutable-js_1776_immutable-js-2006/tags) 的 Linux/amd64 摘要，避免 `latest` 变化。两份镜像标称压缩大小合计约 2 GB，还需预留解压、容器和日志空间。
- 评分器固定为 [swebench 5.0.2](https://pypi.org/project/swebench/5.0.2/)。样本固定，执行环境的主机配置、Docker 版本及传递依赖仍会影响复现。

## 离线检查

以下命令从开源仓库根目录执行。合成样例只依赖 Node.js 24 和 Python 3.12 标准库。若解释器不在 PATH 中，将 `PYTHON` 环境变量设为解释器路径。

```sh
node --test evals/tests/public.test.mjs
```

要核实真实样本，在独立 Python 环境安装 PyArrow。首次 `fetch` 通过 HTTPS 下载约 1.88 MB 的固定文件并核验摘要。随后 `inspect` 只读本地缓存，检查两组补丁参数并打印任务清单。它不运行项目代码。

```sh
python -m pip install pyarrow==24.0.0
python -B evals/public/multilingual.py fetch
python -B evals/public/multilingual.py inspect
```

## 具备容器条件后的正式对照

按[官方环境说明](https://www.swebench.com/SWE-bench/guides/evaluation/)准备隔离的 Linux/amd64 Docker 环境。确认引擎可用、有足够容量且允许获取公开镜像。继续使用已缓存数据的独立 Python 环境。

```sh
docker version
python -m pip install swebench==5.0.2
python -B evals/public/multilingual.py run
```

脚本调用固定版本的 `swebench.harness.run_evaluation.run_instances`，每次只执行一项，测试超时 900 秒。官方命令行会跳过空补丁，因此原始组使用评分器的 `skip_patch=True`，仍执行测试。参考组传入数据集的原始 `patch`，由评分器在另一容器应用。

每次生成独立运行 ID。逐题报告保存在 `logs/run_evaluation/<运行 ID>/<original 或 gold>/<任务 ID>/report.json`。原始组须在全部目标测试上失败且保持全部回归通过，参考组须全部通过并标记 `resolved=true`。任一报告缺失、任务 ID 不符、测试不全、基础设施错误或结果不符合预期时，脚本以非零状态停止，已生成的日志可用于排查。仅四项对照都满足条件才输出完整摘要。此摘要验证评分器，不能作为 LocalCode 解题成绩。

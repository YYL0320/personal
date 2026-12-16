# ADR

架构决策记录（Architecture Decision Record）。

## 收什么

只收**已做、且不易逆转**的决策。判断标准：如果改回去要动到多个模块或重跑验证，才写。

- 收：`0001` 摄入不建全文索引、`0002` embedding 走云端、`0003` 检索入口分批返回——都是"改回去要动好几个模块或重跑验证"的那种
- 不收：某个函数的签名、某个库的小版本、临时调试开关

比 ADR 更上层的东西（形态选择、阶段划分、整体架构）在 `docs/main/` 的总体方案里，不重复写。

## 命名

`NNNN-<kebab-slug>.md`，四位数字从 `0001` 起连续编号，不复用编号。slug 写"决定了什么"，不写"讨论过什么"，例：`0003-batch-vs-single-retrieval-return.md`。

实际文件以下方「清单」为准——**这里不再另举示例文件名**，避免示例与真实条目对不上。

## 清单

| 编号 | 决策 | 状态 | 日期 |
|---|---|---|---|
| [0001](0001-no-fts5-index-in-ingestion.md) | 知识摄入不建全文索引，词面检索整块留给 `M003` | accepted | 2026-12-12 |
| [0002](0002-cloud-embedding-with-probe.md) | embedding 走云端，版本漂移用探针兜 | accepted | 2026-12-12 |
| [0003](0003-batch-vs-single-retrieval-return.md) | 检索入口分两批返回，首屏不等语义路 | accepted | 2026-12-13 |
| [0004](0004-zero-dep-transport.md) | transport 零依赖自写，不引官方 openai SDK | accepted | 2026-12-16 |
| [0005](0005-patient-db-separate-file.md) | 患者库与知识库分文件（`data/patient.sqlite`） | accepted | 2026-12-16 |

## 模板

```markdown
# NNNN. <决策一句话>

- 状态：proposed | accepted | superseded by NNNN
- 日期：YYYY-MM-DD

## 背景
是什么问题逼出了这个决策。

## 决策
我们决定做什么，一句话说清。

## 备选方案
还考虑过什么，各自的代价。

## 后果
好的一面、坏的一面、以后什么情况下该重新考虑。
```

## 边界

ADR 与 `docs/main/` 的总体方案冲突时，以方案当前版本为准，并补一条 ADR 说明为什么改。

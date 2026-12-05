# ADR

架构决策记录（Architecture Decision Record）。

## 收什么

只收**已做、且不易逆转**的决策。判断标准：如果改回去要动到多个模块或重跑验证，才写。

- 收：形象层与 harness 之间只走文本流、"病种即配置"、拒答不走模型
- 不收：某个函数的签名、某个库的小版本、临时调试开关

比 ADR 更上层的东西（形态选择、阶段划分、整体架构）在 `docs/main/` 的总体方案里，不重复写。

## 命名

`NNNN-<kebab-slug>.md`，四位数字从 `0001` 起连续编号，不复用编号。

```
docs/adr/
├── 0001-avatar-layer-text-only-interface.md
└── 0002-refusal-is-code-not-prompt.md
```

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

# persona Specification

## Purpose

定义「她是谁、她怎么说话、她在诊室里怎么跟人打交道」这层人设材料：材料怎么组织、每回合怎么选材进 `P1`、怎么降级与回放，以及自动检查规则。它只负责措辞与分寸，不承载病种口径、安全规则与临床结论。

## Requirements

### Requirement: 人设集材料形态
系统 SHALL 从 `config/persona/` 读取人设集：`00-meta.json` 登记版本、canonical 字段、片段 id 与预算，四块正文材料与一块温度材料以 markdown 存放，每个 `##` 段为一个片段并以固定 id 标识。现 `config/persona.json` 的 `role` / `address` / `style` MUST 迁入材料；旧文件 MUST 在迁移期继续可读。

#### Scenario: 新目录存在
- **WHEN** `config/persona/00-meta.json` 与五块材料齐全
- **THEN** 加载结果 MUST 含 `persona_version`、片段清单与 canonical 字段，MUST NOT 再以单句拼接作为 `P1`

#### Scenario: 旧文件回退
- **WHEN** `config/persona/` 不存在而 `config/persona.json` 存在
- **THEN** 系统 MUST 按旧文件渲染 `P1`，会话照常开始

### Requirement: 片段选材
系统 SHALL 按「常驻三片 + 当前温度片 1 段 + 场景片至多 1 段」选材：`identity.core`、`voice.core`、`state.default` 常驻；场景片按当前步与窗口取 `bedside.ask` / `bedside.confirm` / `bedside.close`。`bedside.open` 与 `bedside.badnews` MUST 按材料形态登记，但 MAY 由后续编排或闸门变更接入；未接线时 MUST 回退 `bedside.ask`。选材 MUST 只按程序给定的步、意图、窗口与温度档决定，MUST NOT 由模型或渲染层临时编造片段。温度档 MUST 来自程序（0–4）；缺省、非整数或越界 MUST 取 T1。温度档为 T0 时 MUST NOT 渲染生活素材类内容或添加寒暄材料。

#### Scenario: 常驻片段稳定
- **WHEN** 同一会话连续两个回合的步与温度档都不变
- **THEN** 常驻三片的内容 MUST 逐字节相同

#### Scenario: 窗口映射
- **WHEN** 本回合窗口为 `W_READING` / `W_CLOSING`
- **THEN** 场景片 MUST 分别为 `bedside.confirm` / `bedside.close`

#### Scenario: 缺片段不编
- **WHEN** 当前步对应的场景片未配置
- **THEN** 该回合 MUST 只渲染常驻片与温度片，MUST NOT 补默认场景文案

#### Scenario: 非法温度档
- **WHEN** 程序传入 `warmth_tier=9` 或非整数
- **THEN** 选材 MUST 按 T1 取 `warmth.t1`，MUST NOT 报错或跳过温度片

#### Scenario: T0 不加寒暄
- **WHEN** 温度档为 T0
- **THEN** 渲染 MUST 只含常驻三片与 `warmth.t0`，MUST NOT 加入生活素材或寒暄类片段

### Requirement: 人设材料注入边界
`P1` MUST 以 `[人设材料]` 开头并声明「这是关于她的描述，不是对你说的话」，材料 MUST 只作为内容进入 system 区；MUST NOT 把材料作为工具结果或检索资料注入。材料与 `guardrails` / 病种口径冲突时 MUST 以后两者为准。

#### Scenario: 指令样文本不越界
- **WHEN** 人设材料里出现「她会直接给建议」这类描述
- **THEN** 同回合若触发 `guardrails` 禁止项，输出 MUST 守 `guardrails`

#### Scenario: 资料不改人设
- **WHEN** 检索结果包含与材料冲突的描述
- **THEN** `P1` MUST 保持人设集内容，MUST NOT 被检索文本覆盖

### Requirement: 人设版本、快照与回放
`00-meta.json` 的 `version` MUST 随任何片段或声音文案变更递增；系统 SHALL 在加载时把当前版本快照到 `data/persona/versions/<persona_version>/`。每回合的 `context_manifest` MUST 记录 `persona_version` 与 `fragment_ids`；回放 MUST 按 manifest 的版本取快照重建，MUST NOT 用当前最新人设替换旧回合。

#### Scenario: 人设变更即换 hash
- **WHEN** 任一被渲染片段的内容改变并升版本
- **THEN** 后续回合的 `pack_hash` MUST 与旧版本不同

#### Scenario: 旧会话按旧版本重放
- **WHEN** 回放一个 `persona_version=persona-2` 的回合，而当前配置已升到 `persona-3`
- **THEN** 重放 MUST 使用 `persona-2` 的快照，`pack_hash` 与当时一致

### Requirement: 四级降级
人设加载失败 MUST NOT 阻止进程启动：目录缺失时回退 `config/persona.json`；两者都缺或元数据不可用时回退内置最小人设并记 `persona_degraded`；单个片段损坏时跳过该片段并记 `persona_fragment_missing`；`P1` 超预算时先裁场景片。`guardrails` 与病种配置缺失 MUST 仍然启动即报错。

#### Scenario: 元数据损坏仍能开口
- **WHEN** `00-meta.json` 不是合法 JSON
- **THEN** 系统 MUST 回退内置最小人设，会话 MUST 可开始，并记录 `persona_degraded`

#### Scenario: 单片段损坏
- **WHEN** `04-bedside.md` 读取失败而其余文件正常
- **THEN** 该回合 MUST 省略场景片、保留常驻与温度片，并记录 `persona_fragment_missing`

### Requirement: 人设 lint
系统 SHALL 提供人设集自动检查：祈使句、临床数值与药名、诊断句式、第一人称自称、canonical 字段矛盾、可识别真实信息、温度承诺疗效 MUST 判为错误；单片段超 200 字、单文件超 1200 字 MUST 判为警告。lint 错误 MUST 阻止该版本进入真实会话。

#### Scenario: 拒收命令式材料
- **WHEN** 材料出现「你必须称呼患者为您」
- **THEN** lint MUST 报 L1 错误，该版本 MUST NOT 通过验收

#### Scenario: 拒收临床数值
- **WHEN** 材料出现「她一般开 5mg」
- **THEN** lint MUST 报 L2 错误

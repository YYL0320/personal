# Spec Delta

## ADDED Requirements

### Requirement: 记忆可见与删除页面

应用 SHALL 提供本机的记忆治理页面与只读接口：按 `patient_id` 列出画像条目、长期记忆条目、情节时间线与该患者的删除审计，并允许按条目删除。页面 MUST 在删除前让操作者确认，MUST 在删除后刷新列表；MUST NOT 新增登录、导出或对外暴露的端口。

#### Scenario: 患者查看系统里存了什么

- **WHEN** 打开 `/memory.html` 并加载 `patient_id=p_default`
- **THEN** 页面分别列出画像、记忆、情节与删除审计，数量与 `GET /api/memory` 的 `counts` 一致

#### Scenario: 删除一条记忆

- **WHEN** 勾选一条记忆并确认删除
- **THEN** 该条不再出现在列表与召回里，删除审计新增一条记录

#### Scenario: 缺患者 id

- **WHEN** 请求 `GET /api/memory` 不带 `patient_id`
- **THEN** 返回 400，不返回任何患者数据

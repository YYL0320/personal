# Tasks

## 1. 闸门

- [x] 1.1 `gates/selfcheck.mjs`：三类断言规则、切句、`gateAnswer`（引用覆盖判定）
- [x] 1.2 `runtime/loop.mjs`：`a9Selfcheck` 接 `gateAnswer`

## 2. 验证

- [x] 2.1 `runtime/test/selfcheck.test.mjs`：三类拦截、读数不误杀、`verified` 放行 / `broken` 仍拦、偏移定位
- [x] 2.2 `tools/retrieval-acceptance.mjs` 第 7 条实跑，九条 9/9

## 3. 收尾

- [x] 3.1 `M003` §11 落地状态、retrieval/README、AGENTS
- [x] 3.2 `openspec validate gates-selfcheck --strict` 后归档

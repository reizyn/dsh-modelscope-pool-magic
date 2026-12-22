## 0.11.1-magic.6

- **修**：`lastKey` / `lastModel` / `lastAt` 之前只有读取没有写入，状态条的「当前 Key」永远是空的。现在代理在成功响应后调用 `pool.noteHit(key.id, upstreamModel)`，与响应头 `x-pool-key` / `x-pool-model` 对齐。
- **文档**：README 改成魔改视角，补上状态条行为、额度来源、冷却与命中、面板接口、导入导出格式、数据目录、排错表，以及三个实现坑（`ctx.effect` 吞异常、钩子在 Context 上 emit、注入自检计数）。

# CHANGES（相对上游 dsh-modelscope-pool 0.11.1）

1. `lib/web.js`：管理页路由 `/modelscope-pool` 增加 `auth: 'anonymous'`。
   原因：桌面窗口的渲染进程用 `Origin: dsh-app://app` 请求同源页面/接口，宿主默认鉴权会 403。
2. `lib/index.js`：`getState()` 增加 `lastKey` / `lastModel` / `lastAt`（最近一次实际使用的 Key、模型、时间）。
3. `lib/index.js`：每 Key 魔粒折算 `const per = 250` → `200`（可改回去，只影响「总额度」展示）。
4. `package.json`：删除 `engines.dsh` 版本约束，装到任意内核版本都不再被拦。
5. `package.json`：`dshGo` 声明统一为「魔搭池」，`composer.strip` 指向 `pool` 面板。
6. 配套界面半 `dsh-modelscope-pool-magic-ui`：桌面/网页右侧圆标 + 状态卡片 + 原生 Key 管理面板。

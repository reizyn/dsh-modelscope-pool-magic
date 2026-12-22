# CHANGES（相对上游 dsh-modelscope-pool 0.11.1）

1. `lib/web.js`：管理页路由 `/modelscope-pool` 增加 `auth: 'anonymous'`。
   原因：桌面窗口的渲染进程用 `Origin: dsh-app://app` 请求同源页面/接口，宿主默认鉴权会 403。
2. `lib/index.js`：`getState()` 增加 `lastKey` / `lastModel` / `lastAt`（最近一次实际使用的 Key、模型、时间）。
3. `lib/index.js`：每 Key 魔粒折算 `const per = 250` → `200`（可改回去，只影响「总额度」展示）。
4. `package.json`：删除 `engines.dsh` 版本约束，装到任意内核版本都不再被拦。
5. `package.json`：`dshGo` 声明统一为「魔搭池」，`composer.strip` 指向 `pool` 面板。
6. 配套界面半 `dsh-modelscope-pool-magic-ui`：桌面/网页右侧圆标 + 状态卡片 + 原生 Key 管理面板。

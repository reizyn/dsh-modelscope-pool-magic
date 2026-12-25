## 0.11.1-magic.8

- **修**：魔搭当日免费魔粒是「懒结算」的——Key 当天没真跑过推理时，余额接口一律回 0，所以昨天用完的 Key 第二天永远读成 0、永远判「额度不足」。新增 `lib/quota.js` 探针：先发一次 1 token 补全（`max_tokens: 1`）把当日额度跑出来，再查余额，那时读到的才是真数。三类结论分开处理：跑通（余额可信）/ 额度类失败（Key 活着、确实没额度）/ 401（令牌无效）。
- **改**：「恢复」不再只是清冷却，而是一整套 重置 → 最小请求测试 → 查余额 → 落地状态；面板「恢复」「恢复全部」和网页管理页的 `restore` / `restoreAll` / `test` 全走同一条链路（`probeOne` / `probeAll`）。
- **改**：跨天自动重算——每 30 秒心跳里比一次北京时间自然日，跨天就把所有非手动停用的 Key 排进探针队列，跑完再判额度，不用手动点。
- **改**：余额 0 的 Key 不再直接判死；今天还没探过的先标「待测」，探过仍是 0 才停到次日 00:01。刷新时顺手把「数字不可信」的 Key 排进队列。
- **新增**：探针串行 + 1.2s 间隔，失败节流（10 分钟、每天 3 次），探针模型不认时自动换候选；`probes.json` 记录「今天已探过」，重启不重复扣魔粒。

## 0.11.1-magic.7

- 面板（手机端单页面）：隐藏每 Key 操作行；Key 不足一页时隐藏上下页；「导出 / 导入」下移到添加表单之下并改名为「导出 key / 导入 key」；「模型」入口移到底部、置于默认模型说明之下
- 刷新：并入原「测试」的逻辑——查额度后自动放回"冷却中/额度不足"的 Key，手动停用的 Key 保持停用；移除独立的「测试」按钮
- 胶囊：文本格式保持 4 段（魔粒 / Key 计数 / 当前模型 / 最近命中的 Key）
- **修**：面板的魔粒总额之前仍按每 Key 250 折算，与胶囊（200）不一致。现在 `MAGIC_PER_KEY` 提到模块级，`magicFigures()` 给胶囊 / 原生面板 / 网页管理页共用同一口径。
- **改**：面板视图树改为单页面结构（顶部 `panelTab` 在 Key 池 / 模型之间切换，详情页底部「返回 Key 池」），删除旧的 `viewPool()` 三页跳转；新增 `keyTable()` / `keyActionRows()` / `btnRow()`。
- **改**：`shortModel()` 去掉厂商前缀（`deepseek-ai/DeepSeek-V3.2` → `DeepSeek-V3.2`，`qwen/qwen3-max` → `qwen3-max`），超过 20 字符再截断，避免胶囊一行放不下。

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

# dsh-modelscope-pool-magic

[![fork of](https://img.shields.io/badge/fork%20of-Yizutt%2Fdsh--modelscope--pool-555.svg)](https://github.com/Yizutt/dsh-modelscope-pool)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.3.0--rc.1-4D6BFE.svg)](https://github.com/deepseek-ai/deepseek-harness)

由AI自动生成以下内容

**魔搭（ModelScope）多 Key 聚合网关的「桌面可见」魔改版**：上游把十几个 API Key 拼成一个 OpenAI 兼容接口、遇到限流自动换 Key，这一层逻辑原样保留；本 fork 把它的内部状态搬到桌面上——剩余多少魔粒、这次走的哪把 Key、哪把在冷却，全部落到界面和 JSON 里，并附一个宿主内的 Key 管理面板。

> 上游：[Yizutt/dsh-modelscope-pool](https://github.com/Yizutt/dsh-modelscope-pool)。协议、轮换、失败转移、模型目录都没改，改动集中在 `index.js` / `web.js` / `overlay.js` / `pool.js` / `proxy.js` 的新增段，逐段列在下面。

---

## 目录

- [为什么魔改](#为什么魔改)
- [改动清单](#改动清单)
- [状态条：一个 36px 的圆标](#状态条一个-36px-的圆标)
- [魔粒是怎么算出来的](#魔粒是怎么算出来的)
- [冷却与命中记录](#冷却与命中记录)
- [宿主内管理面板](#宿主内管理面板)
- [导入与导出 key](#导入与导出-key)
- [数据落在哪](#数据落在哪)
- [安装](#安装)
- [排错表](#排错表)
- [实现笔记：三个真实踩过的坑](#实现笔记三个真实踩过的坑)
- [上游关系与许可](#上游关系与许可)

---

## 为什么魔改

上游的问题不是功能不行，是**看不见**：

- 挂了几 把 Key，哪把在冷却、冷却还剩多久，只有手机 App 里能看到；桌面上什么都看不到。
- 「这次请求到底走的哪把 Key」只能猜。多 Key 池最需要排障的恰恰是这一条。
- 想临时禁用一把 Key、加一把新 Key，要掏出手机或者手改 `~/.dsh/modelscope-pool/keys.json`。
- 额度用光前没有任何提示，第二天早上才发现整池都空了。

所以这个 fork 只做一件事：**把池子的内部状态变成可读、可点的东西**。协议层一行没动。

## 改动清单

| 能力 | 上游 | 本 fork | 落点 |
|---|---|---|---|
| 剩余魔粒 | 仅 dsh-go 面板 | 桌面端常驻圆标 + 展开面板 | `lib/overlay.js`、`lib/quota.js` |
| 冷却可见 | 无 | 圆标上一个三色小点 + 面板里「冷却 N 把」 | `lib/overlay.js`、`lib/pool.js` |
| 命中记录 | 无 | `lastKey` / `lastModel` / `lastAt`，状态条与 `/v1/pool/status` 都读 | `lib/pool.js`、`lib/proxy.js`、`lib/index.js` |
| 桌面端管理 | 只有网页版路由 `/modelscope-pool` | 注入式面板：测 Key、禁用、恢复、换模型 | `lib/web.js`、`lib/index.js` |
| 导入 Key | 只有导出 | 「导出 key」/「导入 key」，吃 JSON 备份和纯文本列表 | `lib/web.js` `/api/import`、`lib/index.js` `collectTokens` |
| 数据目录 | `modelscope-pool` | `modelscope-pool-magic`，首次启动自动搬过去 | `lib/index.js` `migrateLegacy` |
| 自检 | 无 | `state.injected` 计数，用于确认注入真的发生了 | `lib/index.js` |

## 状态条：一个 36px 的圆标

收起态就是界面右侧一个 36px 的圆心，写着一个「池」字，右上角一个小圆点：

| 点位 | 含义 |
|---|---|
| 绿色 | 有可用 Key，未在冷却 |
| 黄色 | 有 Key 在冷却（限流 / 额度不足） |
| 灰色 | 全部不可用，或接口读不到 |

- **拖动**：按住圆标上下拖，位置存 `localStorage`，刷新窗口不跳回原位。
- **展开**：点一下，向左展开成面板；再点「收起」缩回圆标。鼠标在面板或圆标上时不会被自动收起，移开鼠标超过阈值才收。
- **轮询**：每 5 秒拉一次 `/api/state`，只读缓存，不触发新的额度查询。
- **面板内容**：剩余/总魔粒、可用/总 Key、冷却把数、当前模型、当前 Key，以及 `刷新额度`、`全部恢复`、`导出 key`、`导入 key`、`管理`、`原页地址`、`收起` 七个按钮。
- **故障态**：接口挂掉时圆标文字变成「不可用」，计数显示 `—`，而不是显示上一次的旧数假装正常。

## 魔粒是怎么算出来的

魔粒不是本地估算的计数器，是从官方只读接口取的实数：

```
https://modelscope.ai/openapi/v1/magicubes/balance      # 国际版
https://modelscope.cn/openapi/v1/magicubes/balance      # 国内版
```

`lib/quota.js` 的几条约束值得知道：

- **查额度不扣额度**：走的是只读 balance 接口，不是模型调用。
- **顺带认版本**：国际版和国内版的令牌互不通用，所以「哪个站点返回 200」就等于认出了这把 Key 属于哪个版本；401/403 才换另一个站点再试，429/网络错误换站点没用，直接记下。
- **60 秒 TTL + 6 并发**：一次刷几十把 Key 时排队查，批次之间睡 250ms，避免额度接口自己把我们限流（那也是一种 429）。
- **429 是「问得太急」不是「Key 坏了」**：退避重试 3 次，不因为一次 429 就把好 Key 判死。
- **总额**：面板上的 `left` 是所有已知 Key 的 `available_balance` 之和，`total` 是 `total_balance` 之和。
- **未知时降级**：某把 Key 查不到、且从未查到过时，按 `MAGIC_PER_KEY = 250` 估算并在文案里标明，避免显示成 0 让人以为额度没了。

## 冷却与命中记录

`lib/pool.js` 里每把 Key 一个状态位：`until`（冷却到期时间）、`lastReason`、`manual`、`used`、`ok`。

- **自动恢复**：任何一次读状态或取 Key 都会顺手 `_expire()`，到点立刻回到可用集合，不需要定时器。
- **手动禁用**：写一个 100 年后的 `until` 加 `manual` 标记，额度巡检不会把它自动放开——要恢复必须显式点「恢复」。
- **额度用尽**：按 `untilAt` 停到次日 00:01 再恢复。
- **命中记录**（本 fork 新增）：代理层在 `pool.markSuccess(key.id)` 之后调用 `pool.noteHit(key.id, upstreamModel)`，写入 `lastKeyId` / `lastModel` / `lastAt`。外部核对的另一种方式是看响应头：`x-pool-key`、`x-pool-model`、`x-pool-upstream-model`、`x-pool-region`。

## 宿主内管理面板

两条入口，同一套状态：

1. **界面内注入**：往 DSH 的网页/桌面界面右侧塞一个浮层（就是上面那个圆标），点「管理」打开面板。注入方式是订阅宿主的 `webserver/index-inject` 钩子，把 `overlay.js` 作为 `<script>` 塞进 `<head>`——不依赖客户端模块系统，改完 `overlay.js` 刷新窗口就生效。
2. **同源页面**：`http://127.0.0.1:<DSH 网页端口>/modelscope-pool-magic`。

路由的访问控制是双重：

- `auth: 'anonymous'` —— 不要求 DSH 登录态（否则桌面端拿不到凭据，页面直接 401）；
- `isLoopback()` —— 只认 `127.0.0.1/::1` 的直连，其他来源 403。

HTTP 接口：

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/modelscope-pool-magic` | 面板 HTML |
| `GET` | `/modelscope-pool-magic/api/state` | 完整状态（Key 列表、魔粒、冷却、命中、`injected`） |
| `POST` | `/modelscope-pool-magic/api/action` | `refresh` / `test` / `restoreAll` / `disable` / `stop` / `restore` / `remove` / `add` / `setModel`，body `{action, id?, value?}`，返回 `{ok, message}` |
| `GET` | `/modelscope-pool-magic/api/export` | 导出全部 Key |
| `POST` | `/modelscope-pool-magic/api/import` | 导入 Key，body `{keys: ...}` |

错误约定：非 POST → 405，body 解析失败 → 400，能力未提供 → 501，处理异常 → 200 + `{ok:false, message}`（前端按 message 弹 toast，不吞错）。

## 导入与导出 key

**导出**给你一份可读的备份：

```json
{
  "dir": "…/.dsh/modelscope-pool-magic",
  "exportedAt": "2026-12-22T…",
  "keys": [{ "id": "k1", "key": "ms-…", "region": "cn" }]
}
```

**导入**接受三种输入，`lib/index.js` 的 `collectTokens()` 会递归挖出所有像 Key 的字符串（数组、对象、嵌套对象都行，跳过 `exportedAt` / `dir` / `ok` 这类元数据字段），去重后用 `parseKeys` 校验 `^ms-[A-Za-z0-9._-]{8,}$`，再交给 `addKey()`：

1. 本插件的导出 JSON；
2. 旧的 `keys.json` 备份；
3. 纯文本，一行一个 `ms-...`（从别处复制粘贴最方便）。

返回 `{ok, message, count}`，`count` 是这次真正并进池子的把数。

## 数据落在哪

```
$DSH_HOME/modelscope-pool-magic/
├── keys.json        # Key 本体（权限 600）
├── config.json      # 当前模型等
└── cooldowns.json   # 冷却与手动禁用状态
```

首次启动时 `migrateLegacy()` 会把上游 `modelscope-pool/` 的三个文件搬过来（不清空原目录），日志里会打印搬了哪几个文件。

## 安装

### 方式一：本地包

```bash
dsh plugin --profile desktop add /path/to/dsh-modelscope-pool-magic-0.11.1-magic.6.tgz
```

### 方式二：只覆盖代码（改完立刻验证，最快）

```powershell
Copy-Item .\lib\* "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-modelscope-pool-magic\lib\" -Force
```

再重启 App。这比走 `pnpm add` 快得多——后者会重新解析整棵依赖树，遇到别的插件里的 git 依赖还可能卡在网络上。

装好后的自检：

```powershell
# 1) 路由活了（返回 200 + JSON）
curl "http://127.0.0.1:<网页端口>/modelscope-pool-magic/api/state"
# 2) 注入真的发生了（injected 随每次页面加载 +1）
#    在 state JSON 里看 "injected" 字段
# 3) 界面右侧出现「池」圆标
```

## 排错表

| 现象 | 原因 | 处理 |
|---|---|---|
| 界面右侧没有圆标 | 注入钩子没注册上 | 看 `state.injected` 是否增长；为 0 说明监听挂错了对象（见下节） |
| 页面 401 | 路由没声明 `auth: 'anonymous'` | 桌面端不带登录凭据，声明 anonymous + `isLoopback` 才通 |
| 页面 403 `loopback only` | 从非 127.0.0.1 访问（含反向代理） | 本机直连打开 |
| 圆标显示「不可用」 | `/api/state` 取不到 | 先 `curl` 状态接口，再看宿主日志 |
| 导入返回 `count: 0` | 文本里没有合法 `ms-…` | 检查前缀与长度（≥8 位），或直接用导出 JSON |
| 魔粒显示明显偏小 | 该 Key 的 balance 接口查不到，按 250/Key 降级估算 | 面板点「刷新额度」强制重查 |

## 实现笔记：三个真实踩过的坑

写给下一个改这块的人，省一轮调试。

1. **不要在 `ctx.effect()` 里返回 emitter。** 第一版写成
   `ctx.effect(() => webServer.on('webserver/index-inject', cb))`，
   `ctx.effect` 要求回调返回清理函数，返回一个 EventEmitter 会抛错，而这个错被静默吞掉——结果是**界面一切正常，只是什么都没有注入**。

2. **钩子是 `Context` 上 emit 的，不是服务实例。** 宿主侧是
   `this.ctx.emit(this, 'webserver/index-inject', table, peer)`，
   所以订阅必须写 `webCtx.on(...)`；写成 `webServer.on(...)`（服务实例）收不到任何事件。上游的 dsh-go 面板包正是按 `webCtx.on` 写的，所以它一直好使——对照它才定位到问题。

3. **给自检留一个计数器。** 注入回调里 `overlayInjects += 1`，并把它塞进 `state.injected`。这样「UI 没出现」时能立刻区分是「钩子没跑」还是「钩子跑了但脚本挂了」，不用靠猜。

## 上游关系与许可

- 上游：[Yizutt/dsh-modelscope-pool](https://github.com/Yizutt/dsh-modelscope-pool)，MIT。
- 本 fork 同样 MIT，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)（保留上游署名）。
- 改了什么、为什么这么改，都写在 [CHANGES.md](CHANGES.md) 里，按版本记录。

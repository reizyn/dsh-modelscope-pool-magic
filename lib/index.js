// dsh-go 原生插件：魔搭（ModelScope）多 Key 聚合网关。
// 界面只用于看状态和点按，Key 只存在本机文件里，不出现在视图、日志或响应头里。
import { readFile, writeFile, mkdir, chmod, readdir } from 'node:fs/promises'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createCatalog } from './catalog.js'
import { cnDayKey, KeyPool, maskKey, nextQuotaResetAt } from './pool.js'
import { registerPoolProvider, isChatModel } from './provider.js'
import { createProxy, quotaLike } from './proxy.js'
import { createQuotaBook, REGIONS } from './quota.js'
import { createRouter } from './route.js'
import { makeT } from './i18n.js'
import { registerWebAdmin, WEB_ADMIN_PATH } from './web.js'

export const name = 'dsh-modelscope-pool-magic'

// 魔粒估算：每个 Key 满额 200。胶囊、原生面板、网页管理页共用这一口径，
// 三处数字必须始终一致，否则同一块屏上会出现两个不同的「剩余魔粒」。
const MAGIC_PER_KEY = 200
// 胶囊一行放不下完整厂商前缀，去掉它仍能认出是哪个模型；版本号后缀必须留着。
const VENDOR_PREFIX = /^(deepseek|qwen[\d.]*|glm|moonshot|minimax|internlm|baichuan|hunyuan|doubao|ernie|step)[-_.]/i
const shortModel = (id) => {
  const raw = String(id || '')
  // 面板拿到的常是「组织/模型」形式（deepseek-ai/DeepSeek-...），只留模型段。
  const full = raw.includes('/') ? raw.split('/').pop() : raw
  const bare = full.replace(VENDOR_PREFIX, '')
  // 去前缀后太短会丢辨识度（GLM-4.6 → 4.6），那时保留原名。
  const s = bare.length >= 8 ? bare : full
  return s.length > 20 ? `${s.slice(0, 18)}…` : s
}
const magicFigures = (s, sum) => {
  const keys = Number(s?.total ?? 0)
  const total = keys * MAGIC_PER_KEY
  const known = Number(sum?.known ?? 0)
  const unknown = Math.max(0, keys - known)
  const left = known > 0 ? Math.round(Number(sum?.available ?? 0) + unknown * MAGIC_PER_KEY) : total
  return { total, left, used: Math.max(0, total - left) }
}

// 「模型」页只有在这个插件的设置命名空间存在时才显示「魔搭 Key 池」这一行，
// 而命名空间来自这里导出的 Config schema，键就是 loader 里的条目 id。
const HOST_ROOTS = [join(homeDir(), 'profiles', 'web'), '/opt/dsh']
const z = (() => {
  for (const root of HOST_ROOTS) {
    try {
      const load = createRequire(join(root, 'noop.cjs'))
      return load('@deepseek-ai/schemastery')
    } catch {}
  }
  return undefined
})()

const asVolatile = (schema) => (typeof schema?.volatile === 'function' ? schema.volatile() : schema)

// 设置服务只把 volatile 字段投影成可编辑表单；没有 volatile 字段的命名空间会被整条跳过，
// 「模型」页也就看不到这个供应商。
export const Config = z
  ? z.object({
      note: asVolatile(
        z
          .string()
          .default('')
          .description('这里的模型来自本机多 Key 网关；Key、额度与默认模型在对话详情 ›「插件」里的「魔搭 Key 池」面板管理。'),
      ),
    })
  : undefined

const DEFAULTS = {
  port: 8901,
  cooldownMs: 5 * 60_000,
  timeoutMs: 120_000,
  upstream: 'https://api-inference.modelscope.ai/v1',
  // 备用线路：主线路连不上时自动换，客户端无感。
  upstreams: [],
  apiKey: '',
  model: '',
}

function homeDir() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

async function loadConfig(dir) {
  const file = join(dir, 'config.json')
  let config = { ...DEFAULTS }
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'))
    if (raw && typeof raw === 'object') config = { ...config, ...raw }
  } catch {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(file, JSON.stringify(DEFAULTS, null, 2) + '\n', { mode: 0o600 }).catch(() => {})
  }
  config.port = Number(config.port) || DEFAULTS.port
  config.upstreams = Array.isArray(config.upstreams)
    ? config.upstreams.map((u) => String(u ?? '').trim()).filter((u) => /^https?:\/\//.test(u)).slice(0, 4)
    : []
  config.cooldownMs = Math.max(30_000, Number(config.cooldownMs) || DEFAULTS.cooldownMs)
  config.timeoutMs = Math.max(5_000, Number(config.timeoutMs) || DEFAULTS.timeoutMs)
  return config
}

async function saveConfig(dir, config) {
  try {
    const body = JSON.stringify(
      {
        port: config.port,
        cooldownMs: config.cooldownMs,
        timeoutMs: config.timeoutMs,
        upstream: config.upstream,
        upstreams: config.upstreams,
        apiKey: config.apiKey,
        model: config.model ?? '',
      },
      null,
      2,
    )
    await writeFile(join(dir, 'config.json'), body + '\n', { mode: 0o600 })
    await chmod(join(dir, 'config.json'), 0o600).catch(() => {})
  } catch (error) {
    return String(error?.message ?? error)
  }
  return ''
}

const fmtLeft = (ms) => {
  const total = Math.max(0, Math.ceil(ms / 1000))
  if (total >= 3600) return `${Math.floor(total / 3600)} 小时 ${Math.floor((total % 3600) / 60)} 分`
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/** 北京时间 HH:MM，用来显示「冷却至 00:01」这种按天恢复的 Key。 */
const fmtCN = (ms) => {
  if (!ms) return ''
  const d = new Date(Number(ms) + 8 * 3600_000)
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

/** 首次启动把旧版（modelscope-pool）的配置与 Key 复制过来；只补缺，不覆盖。 */
function migrateLegacy(legacy, target) {
  try {
    if (!existsSync(legacy)) return []
    mkdirSync(target, { recursive: true, mode: 0o700 })
    const copied = []
    for (const file of ['config.json', 'keys.json', 'cooldowns.json']) {
      const from = join(legacy, file)
      const to = join(target, file)
      if (existsSync(from) && !existsSync(to)) {
        copyFileSync(from, to)
        copied.push(file)
      }
    }
    return copied
  } catch {
    return []
  }
}

export function apply(ctx) {
  // 诊断：cordis 是否真的把本模块的 Config 挂在 fiber.runtime 上（设置命名空间靠它）。
  try {
    const fiber = ctx?.fiber
    const rt = fiber?.runtime
    globalThis.__poolRuntimeProbe = {
      hasFiber: Boolean(fiber),
      hasRuntime: Boolean(rt),
      runtimeKeys: rt ? Object.keys(rt) : null,
      runtimeConfig: typeof rt?.Config,
      callbackConfig: typeof rt?.callback?.Config,
      hasToJSON: typeof rt?.Config?.toJSON,
    }
  } catch {}
  const legacyDir = join(homeDir(), 'modelscope-pool')
  const dir = join(homeDir(), 'modelscope-pool-magic')
  const migrated = migrateLegacy(legacyDir, dir)
  if (migrated.length > 0) console.log(`[modelscope-pool-magic] 已从 ${legacyDir} 迁移 ${migrated.join(', ')}`)
  const logger = ctx.logger
  let pool
  let proxy
  let config = { ...DEFAULTS }
  let quota
  let catalog
  let providerState = { registered: false, models: 0, error: '' }
  let markStarted = () => {}
  const started = new Promise((resolve) => {
    markStarted = resolve
  })
  let refreshPanel = () => {}
  let refreshStrip = () => {}

  // 慢操作的顶部提示：写进 data.hint，3 秒后自动收起（后台任务不中断）。
  // 必须放在这一层：buildData 在外面读它，放进 inject 回调里会变成未定义变量。
  let notice = ''
  let noticeUntil = 0
  const noticeNow = () => (noticeUntil > Date.now() ? notice : '')
  let noticeTimer = null
  const kicks = new Set()
  const setNotice = (text, ms = 3000) => {
    notice = String(text ?? '')
    noticeUntil = notice ? Date.now() + ms : 0
    try {
      refreshPanel()
    } catch {}
    try {
      refreshStrip()
    } catch {}
    // 立刻推一次：点下就能看到，不用等下一次心跳。
    for (const kick of kicks) {
      try {
        kick()
      } catch {}
    }
    // 到点主动推一次，让提示正好在 3 秒收起，而不是等下一次 1.5 秒心跳。
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = null
    if (noticeUntil > 0) {
      noticeTimer = setTimeout(() => {
        noticeTimer = null
        if (noticeUntil > Date.now()) return
        try {
          refreshPanel()
        } catch {}
        for (const kick of kicks) {
          try {
            kick()
          } catch {}
        }
      }, ms + 60)
      if (typeof noticeTimer.unref === 'function') noticeTimer.unref()
    }
  }
  // Key 级无感路由：模型不变，只换 Key。
  const router = createRouter({ logger })

  const ready = (async () => {
    config = await loadConfig(dir)
    pool = new KeyPool({ dir, cooldownMs: config.cooldownMs, logger })
    await pool.init()
    quota = createQuotaBook({ logger })
    catalog = createCatalog({ regions: REGIONS })
  })()

  /** 魔粒低于这个数就别再用了：一次 deepseek 请求就要 1～2 个魔粒，剩 0/1 必然 429。 */
  const QUOTA_FLOOR = 2
  /** 正在复查额度的 Key，避免同一个 Key 被多次 429 时重复排队。 */
  const requeueing = new Map()

  // ── 探针：当天的免费魔粒是「懒结算」的 ────────────────────────────────
  // 魔搭只在这把 Key 当天真跑过一次推理后，才把当日额度结算进余额；没跑过时
  // 余额接口一律回 0（或者查不到）。所以「余额 0」不能直接判死：先拿最小请求
  // 探一次（1 token 补全，扣 2 魔粒），再查余额——那时读到的才是真数，最后落状态。
  /** 串行探，两个之间留一脚间隔，别让 8 把 Key 一起把上游打限流。 */
  const PROBE_GAP_MS = 1200
  /** 探针自己失败（限流/网络）后的自动重试节流：10 分钟内不再探，一天最多 3 次。 */
  const PROBE_RETRY_MS = 10 * 60_000
  const PROBE_MAX_TRIES = 3
  const probeTries = new Map() // id -> { at, n, day }
  const probeQueue = []
  let probeRunning = false
  let lastDayKey = cnDayKey()
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  /** 探针候选模型：先用当前默认模型（要真实上游 id），quota.js 里还有兜底。 */
  const probeModels = (region) => {
    const list = []
    const current = String(config.model ?? '').trim()
    if (current) {
      if (current.includes('/')) list.push(current)
      const real = catalog?.modelFor?.(current, region)
      if (real && real !== current) list.push(real)
    }
    return list
  }

  /** 按额度落地 Key 状态：够用就恢复，低于下限就停到次日 00:01。 */
  function applyQuota(id, state, { probed = false } = {}) {
    if (!pool || !state?.ok) return
    const entry = pool.keys.find((k) => k.id === id)
    const st = entry && pool.states.get(id)
    if (!st) return
    if (state.available < QUOTA_FLOOR) {
      // 0 魔粒有两种含义：今天真用完了，或者当天额度还没结算（没跑过推理就一直读 0）。
      // 没探过就先探一次，探完再查；探过还是 0 才算真用尽，停到次日 00:01。
      if (!probed && !pool.probedToday(id)) {
        queueProbe(id, '余额为 0，先探一次')
        return
      }
      const untilAt = nextQuotaResetAt()
      if (st.until !== untilAt || st.lastReason !== '额度不足') {
        pool.markFailure(id, '额度不足', `剩余 ${state.available} 魔粒`, untilAt)
      }
    } else if (st.lastReason === '额度不足' || st.lastReason === '额度用尽') {
      // 额度又回来了（充值 / 跨天 / 之前是误判），放回池子。
      pool.restore(id)
    }
  }

  /** 排队探一把 Key（同一把 Key 不重复排队）。返回 false 表示这次跳过。 */
  function queueProbe(id, reason = '') {
    if (!pool || !id) return false
    if (probeQueue.some((job) => job.id === id)) return true
    const today = cnDayKey()
    const tried = probeTries.get(id)
    if (tried && tried.day !== today) probeTries.delete(id)
    const rec = probeTries.get(id)
    if (rec && (rec.n >= PROBE_MAX_TRIES || Date.now() - rec.at < PROBE_RETRY_MS)) return false
    probeQueue.push({ id, reason })
    logger?.info?.(`modelscope-pool: 排队探针 ${id}${reason ? `（${reason}）` : ''}`)
    void drainProbe()
    return true
  }

  async function drainProbe() {
    if (probeRunning) return
    probeRunning = true
    try {
      while (probeQueue.length > 0) {
        const job = probeQueue.shift()
        const today = cnDayKey()
        const rec = probeTries.get(job.id)
        probeTries.set(job.id, {
          at: Date.now(),
          n: (rec && rec.day === today ? rec.n : 0) + 1,
          day: today,
        })
        try {
          const state = await probeOne(job.id)
          // 探针真跑通了（拿到结论），就不算「失败重试」。
          if (state?.probe?.settled) probeTries.delete(job.id)
        } catch (error) {
          logger?.warn?.(`modelscope-pool: 探针失败 ${job.id} ${String(error?.message ?? error)}`)
        }
        refreshPanel()
        refreshStrip()
        if (probeQueue.length > 0) await sleep(PROBE_GAP_MS)
      }
    } finally {
      probeRunning = false
    }
  }

  /**
   * 一把 Key 走完整套：① 重置（清冷却、解除停用）② 最小请求测试
   * ③ 查余额 ④ 用查到的数字落地状态。「恢复」「恢复全部」都走这里。
   */
  async function probeOne(id) {
    if (!pool || !quota) return undefined
    const entry = pool.keys.find((k) => k.id === id)
    if (!entry) return undefined
    pool.restore(id)
    router.clearKey?.(id)
    const state = await quota.probeThenFetch(id, {
      key: entry.key,
      region: entry.region,
      models: probeModels(entry.region),
    })
    const probe = state?.probe
    if (probe?.region) await pool.setRegion(id, probe.region)
    if (state?.region) await pool.setRegion(id, state.region)
    if (probe?.settled) pool.markProbed(id, cnDayKey())
    if (probe && probe.ok === false) {
      // 401 / 非额度类 403：令牌本身不认了，别再让它进轮换。
      pool.disable(id, '令牌无效')
    } else {
      applyQuota(id, state, { probed: true })
    }
    return state
  }

  /**
   * 跨天检测：北京自然日一变，昨天被判「额度不足」的 Key 都得重新结算一遍。
   * 这是「每天自动恢复」的关键——不探，余额就一直是 0，永远判成用尽。
   */
  function checkDay() {
    const today = cnDayKey()
    if (today === lastDayKey) return false
    lastDayKey = today
    probeTries.clear()
    const ids = (pool?.keys ?? [])
      .filter((k) => !pool?.states.get(k.id)?.manual)
      .map((k) => k.id)
    for (const id of ids) queueProbe(id, '跨天重算额度')
    logger?.info?.(`modelscope-pool: 已跨天（${today}），${ids.length} 把 Key 重算魔粒`)
    return true
  }

  /** 刷新时把「数字不可信」的 Key 排进探针队列（余额 0 且今天没探过）。 */
  const probeStale = () => {
    if (!pool || !quota) return 0
    let n = 0
    for (const k of pool.keys) {
      if (pool.probedToday(k.id)) continue
      const state = quota.cached(k.id)
      if (!state?.ok) {
        if (queueProbe(k.id, '余额查不到')) n++
        continue
      }
      if (state.available < QUOTA_FLOOR && queueProbe(k.id, '余额为 0')) n++
    }
    return n
  }

  /** 「恢复全部」：重置 → 测试 → 查询 → 刷新，一把一把来，回执里给分项计数。 */
  const probeAll = async (locale) => {
    const t = makeT(locale)
    if (!pool || !quota) return t('toastNoKeys')
    const ids = pool.keys.map((k) => k.id)
    if (ids.length === 0) return t('toastNoKeys')
    let ok = 0
    let low = 0
    let bad = 0
    let unknown = 0
    for (const [i, id] of ids.entries()) {
      setNotice(`${t('pendingProbe')} ${i + 1}/${ids.length}`, 60_000)
      let state
      try {
        state = await probeOne(id)
      } catch (error) {
        logger?.warn?.(`modelscope-pool: 探针失败 ${id} ${String(error?.message ?? error)}`)
      }
      if (!state?.probe?.settled) unknown++
      else if (!state.ok) bad++
      else if (state.available < QUOTA_FLOOR) low++
      else ok++
      if (i + 1 < ids.length) await sleep(PROBE_GAP_MS)
    }
    refreshPanel()
    refreshStrip()
    return [
      t('toastProbed', { n: ids.length }),
      t('partOk', { ok, total: ids.length }),
      low > 0 ? t('partShort', { n: low }) : '',
      bad > 0 ? t('partInvalid', { n: bad }) : '',
      unknown > 0 ? t('partUnknown', { n: unknown }) : '',
    ]
      .filter(Boolean)
      .join(' · ')
  }

  const sweepQuotaFloor = () => {
    if (!pool || !quota) return
    for (const k of pool.keys) {
      const state = quota.cached(k.id)
      if (state?.ok) applyQuota(k.id, state)
    }
    refreshPanel()
    refreshStrip()
  }

  /** 某个 Key 出现 429 后：一直重查它的额度，查到为止（约 5 分钟窗口）。 */
  const requeueQuota = (id, secret) => {
    if (!quota || !secret) return Promise.resolve()
    if (requeueing.has(id)) return requeueing.get(id)
    const job = (async () => {
      const delays = [0, 5_000, 10_000, 20_000, 40_000, 60_000, 90_000, 120_000]
      for (const wait of delays) {
        if (wait > 0) await new Promise((r) => setTimeout(r, wait))
        const state = await quota.refreshOne(id, secret, { force: true })
        if (state?.ok) {
          if (state.region) await pool.setRegion(id, state.region)
          applyQuota(id, state)
          const st = pool?.states.get(id)
          if (!st || st.until === 0) {
            logger?.info?.(`modelscope-pool: key ${id} 额度已查明（剩余 ${state.available} 魔粒）`)
            refreshPanel()
            refreshStrip()
            return
          }
          // 查到了但确实不够：按额度停用，不必再重试。
          logger?.warn?.(`modelscope-pool: key ${id} 额度不足（剩余 ${state.available} 魔粒），停用到次日 00:01`)
          refreshPanel()
          refreshStrip()
          return
        }
      }
      logger?.warn?.(`modelscope-pool: key ${id} 额度一直查不出来，维持冷却`)
    })().finally(() => requeueing.delete(id))
    requeueing.set(id, job)
    return job
  }

  /**
   * 认出的版本写回 keys.json（只写变化的，避免每次刷新都落盘）。
   * 版本判定就是「哪个站点的额度接口认这个令牌」，顺便把额度也查了。
   */
  const persistRegions = async (ids) => {
    if (!pool || !quota) return
    for (const id of ids ?? pool.keys.map((k) => k.id)) {
      const state = quota.cached(id)
      const region = state?.region
      if (region) await pool.setRegion(id, region)
    }
  }

  /** 额度/模型目录的后台刷新：不阻塞界面，也不用每次重绘都联网。 */
  const refreshQuota = (force = false) => {
    if (!pool || !quota) return Promise.resolve()
    const entries = pool.keys.map((k) => ({ id: k.id, key: k.key, region: k.region }))
    if (entries.length === 0) return Promise.resolve()
    return quota
      .refresh(entries, { force })
      .then(() => persistRegions())
      .then(() => {
        sweepQuotaFloor()
      })
  }
  /**
   * 刷新时顺手把"冷却中/额度不足"的 Key 放回池子。
   * 只处理非手动停用的项——用户主动关掉的 Key 不该被自动打开。
   */
  const recoverCooled = () => {
    if (!pool || !quota) return 0
    let n = 0
    for (const k of pool.keys) {
      if (k.manual || k.state === 'ok') continue
      const st = quota.cached(k.id)
      if (st?.ok && Number(st.available) >= QUOTA_FLOOR) {
        pool.restore(k.id)
        n++
      }
    }
    return n
  }
  const refreshCatalog = (force = false) => {
    if (!pool || !catalog) return Promise.resolve()
    return catalog.list({ force }).then(() => {
      refreshPanel()
    })
  }
  const selectModel = async (model) => {
    const next = String(model ?? '').trim()
    if (!next || next.length > 120) return false
    config.model = next
    await saveConfig(dir, config)
    refreshPanel()
    refreshStrip()
    return true
  }

  const endpoint = () => (proxy?.port ? `http://127.0.0.1:${proxy.port}/v1` : '网关未启动')

  // 面板上的「选中某个 Key / 翻页」是纯前端状态，放在闭包里，刷新视图时保留。
  let keyFocus = ''
  let keyPage = 0
  let deleteArmed = ''
  let panelTab = 'pool' // 单页面内的当前分区：pool / models / key
  const KEYS_PER_PAGE = 10
  const pickedKey = () => (keyFocus && pool?.keys.some((k) => k.id === keyFocus) ? keyFocus : '')


const modelRowOf = (entry, current, t) => {
    const id = String(entry?.id ?? '')
    const isCurrent = id === current
    const regions = entry?.regions ?? []
    const where =
      regions.length > 1
        ? `${t('regionAi')} + ${t('regionCn')}`
        : t.region(regions[0])
    return {
      title: entry?.name || id,
      subtitle: isCurrent ? `${t('currentDefault')} · ${where}` : where,
      trailing: isCurrent ? t('trailingCurrent') : t('trailingUse'),
      icon: isCurrent ? 'check' : 'model',
      tone: isCurrent ? 'good' : undefined,
      action: { id: 'pick-model', args: { model: id } },
    }
  }

  /**
   * 面板和模型页里该显示哪些模型：只显示「池里真的有这个站点的 Key」的那些。
   * 只有国际版 Key 时就不该冒出国内版模型，反之亦然。
   * 站点一个都还没认出来时（刚导入、还没查过额度）先全部显示。
   */
  function visibleModels() {
    const entries = (catalog?.entries ?? []).filter((entry) => isChatModel(entry.id))
    const live = new Set((pool?.keys ?? []).map((k) => k.region).filter((r) => r === 'ai' || r === 'cn'))
    if (live.size === 0) return entries
    return entries.filter((entry) => {
      const regions = entry.regions ?? []
      if (regions.length === 0) return true
      return regions.some((region) => live.has(region))
    })
  }

  function buildData(locale) {
    const t = makeT(locale)
    const s = pool ? pool.status() : { total: 0, available: 0, cooling: 0, keys: [], stats: { requests: 0 } }
    const ids = s.keys.map((k) => k.id)
    const q = quota ? quota.sum(ids) : { available: 0, known: 0 }
    const model = String(config.model ?? '')
    const modelEntry = catalog?.resolve(model)
    const currentModel = modelEntry?.id ?? model
    const models = visibleModels()
    const routing = router.snapshot()
    const routed =
      routing.blockedPairs > 0 ? ` ${t('routed', { n: routing.blockedPairs })}` : ''
    const busy = noticeNow()
    // 余额读到 0 但今天还没探过：多半是当天额度还没结算，界面得说清楚别让人以为真用光了。
    const maybeUnsettled = (pool?.keys ?? []).some((k) => {
      const st = quota?.cached(k.id)
      return st?.ok && st.available < QUOTA_FLOOR && !pool.probedToday(k.id)
    })
    const hint =
      busy ||
      (s.total === 0
        ? t('hintNoKeys')
        : maybeUnsettled
          ? `${t('hintNeedProbe')}${routed}`
          : s.cooling > 0
            ? `${t('hintCooling')}${routed}`
            : model
              ? `${t('hintModel', { model })}${routed}`
              : `${t('hintIdle')}${routed}`)

    // 扇形图：Key 池的状态分布（可用 / 额度不足 / 令牌无效 / 其他冷却）
    const order = [
      ['ready', t('bucketReady'), (k) => k.state === 'ok'],
      [
        'low',
        t('bucketLow'),
        (k) => k.reason === '额度不足' || k.reason === '额度用尽',
      ],
      ['invalid', t('bucketInvalid'), (k) => k.reason === '令牌无效'],
      [
        'other',
        t('bucketOther'),
        (k) => k.state !== 'ok' && !['额度不足', '额度用尽', '令牌无效'].includes(k.reason),
      ],
    ]
    const counts = order.map(([key, label, test]) => ({
      key,
      label,
      value: s.keys.filter(test).length,
    }))
    const live = counts.filter((row) => row.value > 0)
    const lowCount = counts.find((row) => row.key === 'low')?.value ?? 0
    const readyCount = counts.find((row) => row.key === 'ready')?.value ?? 0
    const share = {
      kind: 'donut',
      categories: live.map((row) => row.label),
      series: [{ name: 'Key', values: live.map((row) => row.value) }],
      unit: t('unitKey'),
      caption:
        s.total === 0
          ? t('captionNoKeys')
          : t('captionTotal', { total: s.total, ok: readyCount, low: lowCount }),
    }

    // 魔粒：与网页圆标同一口径（每 Key 满额 MAGIC_PER_KEY），没查到的按满额算，不凭空记「已用」。
    const mf = magicFigures(s, q)
    const magicTotal = mf.total
    const magicLeft = mf.left
    const magicUsed = mf.used
    const magic = {
      total: magicTotal,
      left: magicLeft,
      used: magicUsed,
      caption:
        s.total === 0
          ? t('magicCaptionEmpty')
          : t('magicCaption', {
              total: magicTotal,
              keys: s.total,
              per: MAGIC_PER_KEY,
              left: magicLeft,
              used: magicUsed,
            }),
      brief: t('magicBarCaption', { left: magicLeft, total: magicTotal }),
      categories: [t('magicLeft'), t('magicUsed')],
      series: [{ name: 'Magicubes', values: [magicLeft, magicUsed] }],
    }

    const pageCount = Math.max(1, Math.ceil(s.total / KEYS_PER_PAGE))
    keyPage = Math.min(Math.max(0, keyPage), pageCount - 1)
    const pageNo = keyPage + 1
    const pageKeys = s.keys.slice(keyPage * KEYS_PER_PAGE, keyPage * KEYS_PER_PAGE + KEYS_PER_PAGE)

    // 单个 Key 的详情（完整令牌只在本机面板显示，日志/响应头里永远只有掩码）。
    const focusRow = keyFocus ? s.keys.find((k) => k.id === keyFocus) : undefined
    const focusRaw = keyFocus ? pool.keys.find((k) => k.id === keyFocus) : undefined
    const focusState = focusRow ? quota?.cached(focusRow.id) : undefined
    const focusData = focusRow
      ? {
          title: `${focusRow.id} · ${focusRow.masked}`,
          rows: [
            [t('rowToken'), focusRaw?.key ?? '—'],
            [t('rowSite'), t.region(focusRow.region)],
            [
              t('rowQuota'),
              focusState?.ok
                ? t('quotaDetail', {
                    n: focusState.available,
                    total: focusState.total,
                    frozen: focusState.frozen,
                  })
                : focusState
                  ? t('quotaFailed', { error: focusState.error })
                  : t('quotaNever'),
            ],
            [
              t('rowState'),
              focusRow.state === 'ok'
                ? t('stateReady')
                : focusRow.manual
                  ? t('stateManual')
                  : `${t.reason(focusRow.reason) || t('hintKeyFallback')}${
                      focusRow.untilAt ? ` · ${t('coolingUntil', { time: fmtCN(focusRow.untilAt) })}` : ''
                    }`,
            ],
            [
              t('rowFails'),
              t('failsDetail', {
                n: focusRow.fails,
                error: focusRow.lastError || t('none'),
                used: focusRow.used ? t('usedSuffix', { n: focusRow.used }) : '',
              }),
            ],
          ],
          hint: t('hintKeyDetail'),
        }
      : { title: t('focusEmpty'), rows: [], hint: '' }

    // 模型列表按站点分组：国际版 → 国内版 → 双站，名字用短名。
    const modelRows = []
    for (const region of ['ai', 'cn']) {
      const group = models.filter((entry) => entry.regions?.length === 1 && entry.regions[0] === region)
      if (group.length === 0) continue
      modelRows.push({
        title: t.region(region),
        icon: 'globe',
        tone: 'info',
        subtitle: t('groupCount', { n: group.length }),
      })
      for (const entry of group) modelRows.push(modelRowOf(entry, currentModel, t))
    }
    const both = models.filter((entry) => (entry.regions?.length ?? 0) > 1)
    if (both.length > 0) {
      modelRows.push({
        title: t('groupBoth'),
        icon: 'globe',
        tone: 'info',
        subtitle: t('groupCount', { n: both.length }),
      })
      for (const entry of both) modelRows.push(modelRowOf(entry, currentModel, t))
    }
    const unknownRegion = models.filter((entry) => (entry.regions?.length ?? 0) === 0)
    if (unknownRegion.length > 0) {
      modelRows.push({
        title: t('groupUnknown'),
        icon: 'globe',
        tone: 'info',
        subtitle: t('groupCount', { n: unknownRegion.length }),
      })
      for (const entry of unknownRegion) modelRows.push(modelRowOf(entry, currentModel, t))
    }

    return {
      available: s.available,
      cooling: s.cooling,
      share,
      shareTitle: t('shareTitle'),
      magicubes: q.known > 0 ? String(q.available) : '—',
      magic,
      endpoint: endpoint(),
      hint,
      modelTitle:
        models.length === 0
          ? t('modelsTitleEmpty')
          : t('modelsTitleCount', {
              n: models.length,
              current: modelEntry?.name ?? model ?? t('modelNotPicked'),
            }),
      keyTitle:
        s.total === 0
          ? t('keyTitleEmpty')
          : t('keyTitlePage', { total: s.total, page: pageNo, pages: pageCount }),
      newKey: '',
      keyPager:
        s.total > KEYS_PER_PAGE
          ? t('keyPager', { page: pageNo, pages: pageCount, size: KEYS_PER_PAGE })
          : '',
      keys: pageKeys.map((k) => {
        const state = quota?.cached(k.id)
        const used = t('usedTimes', { n: k.used })
        const money = state?.ok
          ? t('quotaLeft', { n: state.available })
          : state && !state.ok
            ? t('quotaUnknown', { error: String(state.error).slice(0, 24) })
            : t('quotaUnchecked')
        const region = t.region(k.region)
        return {
          title: `${k.id} · ${k.masked}${k.id === keyFocus ? t('selectedMark') : ''}`,
          subtitle: k.reason
            ? `${t.reason(k.reason)}（${t('failTimes', { n: k.fails })}）· ${money} · ${region}`
            : `${money} · ${region} · ${used}`,
          trailing:
            k.state === 'ok'
              ? t('stateReady')
              : k.manual
                ? t('stateDisabled')
                : k.untilAt
                  ? t('coolingUntil', { time: fmtCN(k.untilAt) })
                  : t('coolingLeft', { time: fmtLeft(k.leftMs) }),
          icon: k.state === 'ok' ? 'cloud' : k.manual ? 'remove' : 'time',
          tone: k.state === 'ok' ? 'good' : k.manual ? 'bad' : 'warn',
          action: { id: 'key-open', args: { id: k.id } },
        }
      }),
      focus: focusData,
      models: modelRows,
    }
  }
  /**
   * 单页面：顶部一行切换（Key 池 / 模型），点 Key 行进入详情，详情页底部返回。
   * 视图树在每次 refresh 时重新求值，分区靠模块变量 panelTab 切换，
   * 切换动作返回 { refresh: true } 让 App 重新取视图。
   */
  /** 一行四颗等宽按钮：row 等分四列，每列一颗，各占 25%。 */
  const btnRow = (items) => ({
    type: 'grid',
    columns: items.length,
    // plain：去掉按钮底色，视觉上接近文字链接，比实心按钮矮一截
    children: items.map((item) => ({ type: 'actions', items: [{ ...item, style: 'plain' }] })),
  })

  /** 照抄网页版的表格：ID / 站点 / 状态 / 额度；操作按钮在表格下面单独成行。 */
  const keyTable = (t) => {
    const s = pool ? pool.status() : { total: 0, keys: [] }
    const pageCount = Math.max(1, Math.ceil(s.total / KEYS_PER_PAGE))
    const page = Math.min(Math.max(0, keyPage), pageCount - 1)
    const slice = s.keys.slice(page * KEYS_PER_PAGE, page * KEYS_PER_PAGE + KEYS_PER_PAGE)
    const rows = slice.map((k) => {
      const state = quota?.cached(k.id)
      // 今天还没探过的 0 魔粒不能直接当 0 显示，标成「待测」——点一下恢复就会真测出来。
      const pending =
        k.state === 'ok' && state?.ok && state.available < QUOTA_FLOOR && !pool?.probedToday(k.id)
      const quotaText = pending
        ? t('quotaPending')
        : state
          ? state.ok
            ? String(state.available)
            : '?'
          : '–'
      const flag = k.state === 'ok' ? t('stateReady') : k.manual ? t('stateDisabled') : t('coolingShort')
      return [k.id, t.region(k.region), flag, quotaText]
    })
    if (!rows.length) rows.push(['—', t('tableEmptyRow'), '', ''])
    return {
      type: 'table',
      columns: [
        { label: 'ID' },
        { label: t('colSite') },
        { label: t('colState') },
        { label: t('colQuota'), align: 'end' },
      ],
      rows,
    }
  }

  /** 表格下面每个 Key 一行操作：不用点进详情就能动它。 */
  const keyActionRows = (t) => {
    const s = pool ? pool.status() : { total: 0, keys: [] }
    const pageCount = Math.max(1, Math.ceil(s.total / KEYS_PER_PAGE))
    const page = Math.min(Math.max(0, keyPage), pageCount - 1)
    const slice = s.keys.slice(page * KEYS_PER_PAGE, page * KEYS_PER_PAGE + KEYS_PER_PAGE)
    const rows = []
    for (const k of slice) {
      const ops = []
      if (k.state === 'ok' || k.manual) {
        ops.push({ label: t('shortDisable'), action: { id: 'key-disable', args: { id: k.id } } })
      } else {
        ops.push({ label: t('shortRestore'), action: { id: 'key-restore', args: { id: k.id } } })
      }
      ops.push({ label: t('shortStop'), action: { id: 'key-stop', args: { id: k.id } } })
      ops.push({ label: t('btnDetail'), action: { id: 'key-open', args: { id: k.id } } })
      ops.push({ label: t('shortDelete'), action: { id: 'key-delete', args: { id: k.id } } })
      rows.push(btnRow(ops))
    }
    return rows
  }

  /**
   * 面板三张脸（池 / 详情 / 模型），全部只用 v1 控件：
   * stack row text metric progress table actions callout keyValue textField form。
   * 布局照网页版自上而下，按钮用四列 plain，尽量少占高度。
   */
  const viewPanel = (scope, caps) => {
    const t = makeT(caps?.locale)
    // 一页装得下（≤ KEYS_PER_PAGE 个 Key）就不显示上一页/下一页。
    const paged = (pool ? pool.status().total : 0) > KEYS_PER_PAGE

    if (panelTab === 'key') {
      return {
        v: 2,
        type: 'stack',
        title: t('pageKey'),
        accent: 'teal',
        children: [
          { type: 'text', text: { $: 'data.focusTitle' }, style: { size: 'title', weight: 'bold' } },
          { type: 'keyValue', items: { $: 'data.focusRows' } },
          btnRow([
            { label: t('shortDisable'), action: { id: 'key-disable' } },
            { label: t('shortStop'), action: { id: 'key-stop' } },
            { label: t('shortRestore'), action: { id: 'key-restore' } },
            { label: t('shortDelete'), action: { id: 'key-delete' } },
          ]),
          { type: 'callout', tone: 'warn', text: { $: 'data.focusHint' } },
          { type: 'actions', items: [{ label: t('btnBack'), icon: 'list', action: { id: 'key-back' } }] },
        ],
      }
    }

    if (panelTab === 'models') {
      return {
        v: 2,
        type: 'stack',
        title: t('pageModels'),
        accent: 'teal',
        children: [
          { type: 'text', text: { $: 'data.modelTitle' }, style: { size: 'title', weight: 'bold' } },
          { type: 'list', items: { $: 'data.models' } },
          btnRow([
            { label: t('shortReload'), action: { id: 'refresh-models' } },
            { label: t('shortBack'), action: { id: 'tab-pool' } },
          ]),
        ],
      }
    }

    return {
      v: 2,
      type: 'stack',
      title: t('pagePool'),
      accent: 'teal',
      children: [
        { type: 'callout', tone: 'info', text: { $: 'data.hint' } },
        {
          type: 'row',
          children: [
            { type: 'metric', label: t('metricReady'), value: { $: 'data.available' }, tone: 'good' },
            { type: 'metric', label: t('metricCooling'), value: { $: 'data.cooling' }, tone: 'warn' },
            { type: 'metric', label: t('metricMagicubes'), value: { $: 'data.magicubes' }, tone: 'info' },
          ],
        },
        {
          type: 'progress',
          label: t('magicLabel'),
          value: { $: 'data.magic.left' },
          max: { $: 'data.magic.total' },
          caption: { $: 'data.magic.brief' },
          tone: 'good',
        },
        btnRow([
          { label: t('shortRefresh'), action: { id: 'refresh' } },
          { label: t('shortRestoreAll'), action: { id: 'restore-all' } },
        ]),
        keyTable(t),
        { type: 'text', text: { $: 'data.keyTitle' }, tone: 'muted', style: { size: 'caption' } },
        ...(paged
          ? [
              btnRow([
                { label: t('shortPrev'), action: { id: 'key-prev' } },
                { label: t('shortNext'), action: { id: 'key-next' } },
              ]),
            ]
          : []),
        {
          type: 'form',
          submitLabel: t('formSubmit'),
          submit: 'add-form',
          children: [
            {
              type: 'textField',
              label: t('fieldLabel'),
              bind: 'data.newKey',
              placeholder: t('fieldPlaceholder'),
              multiline: true,
              maxLines: 4,
            },
          ],
        },
        btnRow([
          { label: t('shortExport'), action: { id: 'export-keys' } },
          { label: t('shortImport'), action: { id: 'import-keys' } },
        ]),
        { type: 'text', text: { $: 'data.modelBrief' }, tone: 'muted', style: { size: 'caption' } },
        btnRow([{ label: t('shortModel'), action: { id: 'tab-models' } }]),
      ],
    }
  }

  /** 一个面板一份数据：三个分区的字段一次推全，视图按 panelTab 只画其中一块。 */
  const buildPanelData = (locale) => {
    const d = buildData(locale)
    return {
      available: d.available,
      cooling: d.cooling,
      magicubes: d.magicubes,
      share: d.share,
      magic: d.magic,
      hint: d.hint,
      keyTitle: d.keyTitle,
      keys: d.keys,
      newKey: '',
      focusTitle: d.focus.title,
      focusRows: d.focus.rows,
      focusHint: d.focus.hint || makeT(locale)('hintKeyFallback'),
      modelTitle: d.modelTitle,
      modelBrief: makeT(locale)('modelCurrent', {
        name: String(config.model ?? '') || makeT(locale)('tabModels'),
      }),
      models: d.models,
    }
  }
  /** 从粘贴的内容里抠出所有令牌：一行一个也行，逗号/空格混着也行。 */
  const parseKeys = (raw) =>
    String(raw ?? '')
      .split(/[\s,;、，；]+/)
      .map((t) => t.trim())
      .filter((t) => /^ms-[A-Za-z0-9._-]{8,}$/.test(t))
      .filter((t, i, arr) => arr.indexOf(t) === i)

  /** 导入文件里到处找 Key：备份 JSON、keys.json、纯文本都认。 */
  const collectTokens = (value, out = []) => {
    if (typeof value === 'string') {
      for (const token of parseKeys(value)) out.push(token)
      return out
    }
    if (Array.isArray(value)) {
      for (const item of value) collectTokens(item, out)
      return out
    }
    if (value && typeof value === 'object') {
      for (const [field, inner] of Object.entries(value)) {
        if (field === 'exportedAt' || field === 'dir' || field === 'ok') continue
        collectTokens(inner, out)
      }
    }
    return out
  }

  /** 表单提交回来的值形状不固定：字符串、{newKey}、{'data.newKey'} 都见过，统统认。 */
  const pickText = (value) => {
    if (typeof value === 'string') return value
    if (!value || typeof value !== 'object') return ''
    for (const key of ['newKey', 'data.newKey', 'value', 'text', 'input']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key]
    }
    for (const item of Object.values(value)) {
      if (typeof item === 'string' && item.trim()) return item
    }
    return ''
  }

  /** 从泡里抠令牌、批量入库。入库是本地写文件，很快；认站点和查额度放后台。 */
  /** 备份固定落在手机下载目录，重装引擎也不会丢。 */
  const BACKUP_DIR = '/sdcard/Download/DSH-Go'
  const BACKUP_PATTERN = /^magic-pool-backup-.*\.json$/

  /** 导出：整池（含明文令牌）写成一个 JSON 文件，权限 600。 */
  const exportKeys = async (locale) => {
    const t = makeT(locale)
    const keys = pool ? [...pool.keys] : []
    if (keys.length === 0) return { toast: t('toastNoKeys'), refresh: true }
    await mkdir(BACKUP_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const file = join(BACKUP_DIR, `magic-pool-backup-${stamp}.json`)
    const payload = {
      kind: 'modelscope-pool-backup',
      exportedAt: new Date().toISOString(),
      keys: keys.map((k) => ({ id: k.id, key: k.key, region: k.region, label: k.label ?? '' })),
    }
    await writeFile(file, JSON.stringify(payload, null, 2), { mode: 0o600 })
    return { toast: t('toastExported', { n: keys.length }), refresh: true }
  }

  /** 导入：读 DSH-Go 里最新的那个备份文件，逐条去重后入库。 */
  const importKeys = async (locale) => {
    const t = makeT(locale)
    let names = []
    try {
      names = (await readdir(BACKUP_DIR)).filter((n) => BACKUP_PATTERN.test(n)).sort()
    } catch {
      return { toast: t('toastImportNone'), refresh: true }
    }
    if (names.length === 0) return { toast: t('toastImportNone'), refresh: true }
    const name = names[names.length - 1]
    const text = await readFile(join(BACKUP_DIR, name), 'utf8')
    const result = await addKey(text, locale)
    return { toast: `${t('toastImported')} · ${result?.toast ?? ''}`, refresh: true }
  }

  const addKey = async (raw, locale) => {
    const t = makeT(locale)
    const text = String(raw ?? '').trim()
    if (!text) return { toast: t('toastNoInput') }
    const tokens = parseKeys(text)
    if (tokens.length === 0) return { toast: t('toastNotMs') }

    const added = []
    const skipped = []
    for (const token of tokens) {
      const result = await pool.add(token)
      if (result.ok) added.push({ id: result.id, token })
      else skipped.push(result.error)
    }
    if (added.length === 0) return { toast: skipped[0] ?? t('toastNoNew') }

    // 先给用户一个立刻的答复，几十个 Key 也不用等。
    const bits = [t('addDone', { n: added.length })]
    if (skipped.length > 0) bits.push(t('addSkipped', { n: skipped.length }))
    refreshPanel()
    refreshStrip()

    // 后台逐个认站点 / 查额度：失败的不阻塞入库，也不影响下一批。
    void (async () => {
      let invalid = 0
      let low = 0
      const regions = { ai: 0, cn: 0 }
      for (const { id, token } of added) {
        try {
          const state = await quota.refreshOne(id, token, { force: true })
          if (!state?.ok) {
            invalid++
            pool.markFailure(id, '\u4ee4\u724c\u65e0\u6548', String(state?.error ?? '').slice(0, 80))
            continue
          }
          if (state.region) {
            regions[state.region]++
            await pool.setRegion(id, state.region)
          }
          applyQuota(id, state)
          if (state.available < QUOTA_FLOOR) low++
        } catch {}
      }
      refreshPanel()
      refreshStrip()
      const tail = [t('addDone', { n: added.length })]
      if (regions.ai > 0) tail.push(t('addIntl', { n: regions.ai }))
      if (regions.cn > 0) tail.push(t('addCn', { n: regions.cn }))
      if (low > 0) tail.push(t('addLow', { n: low }))
      if (invalid > 0) tail.push(t('addInvalid', { n: invalid }))
      setNotice(tail.join(t('joinArrow')))
    })()

    return { toast: bits.join(t('joinArrow')) }
  }

  ctx.inject(['dshGo'], (dshCtx) => {
    const dshGo = dshCtx.dshGo
    refreshPanel = () => {
      try {
        dshGo.refresh('pool')
      } catch {}
    }
    refreshStrip = () => {
      try {
        dshGo.refresh('pool-strip')
      } catch {}
    }

/** 面板数据推流的通用外壳：内容变了才重绘，面板一关就停。 */
    const panelData = (build) => (scope, emit, caps) => {
        let stopped = false
        let lastJson = ''
        const tick = () => {
          if (stopped) return
          try {
            const payload = build(caps?.locale)
            const json = JSON.stringify(payload)
            if (json === lastJson) return // 没有变化就不重绘，界面元素保持稳定
            lastJson = json
            emit(payload)
          } catch {}
        }
        ready
          .then(() => {
            tick()
            kicks.add(tick)
            const timer = setInterval(tick, 1500)
            if (typeof timer.unref === 'function') timer.unref()
            stop = () => {
              kicks.delete(tick)
              clearInterval(timer)
            }
          })
          .catch(() => {})
        let stop = () => {}
        return () => {
          stopped = true
          kicks.delete(tick)
          stop()
        }
    }

    // 点按必须 3 秒内返回，否则 App 会提示「没有响应」。
    // 联网的慢操作因此不在点按里等：先把一句话挂到面板顶部（data.hint），
    // 3 秒后自动收起，真正的活儿在后台继续跑，跑完再挂一句结果，同样 3 秒收起。
    const running = new Set()
    const runInBackground = (key, label, work) => {
      if (running.has(key)) return { toast: label }
      running.add(key)
      setNotice(label)
      void (async () => {
        let message = ''
        try {
          message = String((await work()) ?? '')
        } catch (error) {
          message = String(error?.message ?? error ?? '')
        } finally {
          running.delete(key)
        }
        setNotice(message)
      })()
      return { refresh: true }
    }

    const panelActions = {
        'tab-pool'() {
          panelTab = 'pool'
          return { refresh: true }
        },
        'tab-models'() {
          panelTab = 'models'
          return { refresh: true }
        },
        refresh(scope, event) {
          const t = makeT(event?.locale)
          return runInBackground('refresh', t('pendingRefresh'), async () => {
            await refreshQuota(true)
            const restored = recoverCooled()
            const queued = probeStale()
            await refreshCatalog(true)
            return restored > 0
              ? t('toastRefreshedRestored', { n: restored })
              : queued > 0
                ? t('toastQueuedProbe', { n: queued })
                : t('toastQuotaUpdated')
          })
        },
        async 'pick-model'(scope, event) {
          const t = makeT(event?.locale)
          const model = String(event?.value?.model ?? '')
          const ok = await selectModel(model)
          return ok
            ? { toast: t('toastModelSet', { model }), refresh: true }
            : { toast: t('toastModelBad') }
        },
        // 恢复 = 重置 + 测试 + 查询：0 魔粒必须真跑一次才读得出真数，只清状态没用。
        'restore-all'(scope, event) {
          const t = makeT(event?.locale)
          return runInBackground('restore-all', t('pendingProbe'), () => probeAll(event?.locale))
        },
        // 单 Key 控制：先点列表里的某一行选中，再用下面四个按钮。
        'key-open'(scope, event) {
          const t = makeT(event?.locale)
          const id = String(event?.value?.id ?? '')
          if (!id) return { toast: t('toastNoKeyId') }
          keyFocus = id
          deleteArmed = ''
          panelTab = 'key'
          return { refresh: true }
        },
        'key-prev'(scope, event) {
          const t = makeT(event?.locale)
          if (keyPage <= 0) return { toast: t('toastFirstPage') }
          keyPage--
          return { refresh: true }
        },
        'key-next'(scope, event) {
          const t = makeT(event?.locale)
          const pages = Math.max(1, Math.ceil((pool?.keys.length ?? 0) / KEYS_PER_PAGE))
          if (keyPage >= pages - 1) return { toast: t('toastLastPage') }
          keyPage++
          return { refresh: true }
        },
        'key-disable'(scope, event) {
          const t = makeT(event?.locale)
          const id = String(event?.value?.id ?? '') || pickedKey()
          if (!id) return { toast: t('toastNoPick') }
          pool.disable(id, '手动禁用')
          router.clearKey?.(id)
          refreshPanel()
          refreshStrip()
          return { toast: t('toastDisabled', { id }), refresh: true }
        },
        'key-stop'(scope, event) {
          const t = makeT(event?.locale)
          const id = String(event?.value?.id ?? '') || pickedKey()
          if (!id) return { toast: t('toastNoPick') }
          pool.stop(id, '手动停用', nextQuotaResetAt())
          router.clearKey?.(id)
          refreshPanel()
          refreshStrip()
          return { toast: t('toastStopped', { id }), refresh: true }
        },
        'key-restore'(scope, event) {
          const t = makeT(event?.locale)
          const id = String(event?.value?.id ?? '') || pickedKey()
          if (!id) return { toast: t('toastNoPick') }
          return runInBackground(`restore-${id}`, t('pendingProbe'), async () => {
            const state = await probeOne(id)
            if (!state) return t('toastNoKeyId')
            if (!state.probe?.settled) return t('toastProbeUnknown', { id })
            if (!state.ok) return t('toastInvalidOne', { id })
            if (state.available < QUOTA_FLOOR) return t('toastStopped', { id })
            return t('toastProbedOne', { id, left: state.available })
          })
        },
        'key-delete'(scope, event) {
          const t = makeT(event?.locale)
          const id = String(event?.value?.id ?? '') || pickedKey()
          if (!id) return { toast: t('toastNoPick') }
          // 删令牌不可撤销，要求连点两次。
          if (deleteArmed !== id) {
            deleteArmed = id
            return { toast: t('toastDeleteArm', { id }), refresh: true }
          }
          deleteArmed = ''
          void pool.remove(id).then(() => {
            quota?.forget?.(id)
            keyFocus = ''
            refreshPanel()
            refreshStrip()
          })
          return { toast: t('toastDeleted', { id }), refresh: true }
        },
        async 'add-form'(scope, event) {
          const t = makeT(event?.locale)
          const raw = pickText(event?.value)
          if (!raw) return { toast: t('toastNoInput'), refresh: true }
          const result = await addKey(raw, event?.locale)
          return { toast: result?.toast ?? t('toastNoNew'), refresh: true }
        },
        'key-back'() {
          panelTab = 'pool'
          return { refresh: true }
        },
        'export-keys'(scope, event) {
          return exportKeys(event?.locale)
        },
        'import-keys'(scope, event) {
          return importKeys(event?.locale)
        },
        'refresh-models'(scope, event) {
          const t = makeT(event?.locale)
          return runInBackground('models', t('pendingModels'), async () => {
            await refreshCatalog(true)
            return t('toastModelsReloaded')
          })
        },
    }
    dshGo.panel('pool', { view: viewPanel, data: panelData(buildPanelData), actions: panelActions })

    dshGo.strip('pool-strip', {
      data(scope, emit, caps) {
        const t = makeT(caps?.locale)
        let stop = () => {}
        let lastText = ''
        const tick = () => {
          const s = pool ? pool.status() : { total: 0, available: 0, cooling: 0 }
          const ids = (s.keys ?? []).map((k) => k.id)
          const q = quota ? quota.sum(ids) : { available: 0, known: 0 }
          // 文案与网页圆标一致：魔粒 剩余/总额 · Key 可用/总数 · 当前模型 · 最近命中的 Key。
          const mf = magicFigures(s, q)
          const model = shortModel(pool?.lastModel || config.model) || t('stripModelAuto')
          const keyId = String(pool?.lastKeyId || '') || t('stripKeyNone')
          const payload =
            s.total === 0
              ? { text: t('stripEmpty'), tone: 'warn' }
              : {
                  text: t('stripText', {
                    left: mf.left,
                    magic: mf.total,
                    ok: s.available,
                    total: s.total,
                    model,
                    key: keyId,
                  }),
                  tone: s.available > 0 ? (s.cooling > 0 ? 'warn' : 'good') : 'bad',
                }
          const json = JSON.stringify(payload)
          if (json === lastText) return
          lastText = json
          emit(payload)
        }
        ready
          .then(() => {
            tick()
            const timer = setInterval(tick, 5000)
            if (typeof timer.unref === 'function') timer.unref()
            stop = () => clearInterval(timer)
          })
          .catch(() => {})
        return () => stop()
      },
    })

  })

  // 插件卸载时必须收尾：停掉心跳、关掉网关，否则热重载会留下占着端口的僵尸实例。
  const cleanups = []
  const onDispose = (fn) => {
    cleanups.push(fn)
    try {
      ctx.effect?.(() => () => {
        try {
          fn()
        } catch {}
      })
    } catch {}
  }

  ready
    .then(() => {
      const stopWatch = pool.startWatch(() => {
        refreshPanel()
        refreshStrip()
      })
      onDispose(stopWatch)
      refreshQuota(true).then(() => sweepQuotaFloor()).catch(() => {})
      refreshCatalog(true).catch(() => {})
      const quotaTimer = setInterval(() => {
        refreshQuota(false).catch(() => {})
      }, 300_000)
      const catalogTimer = setInterval(() => {
        refreshCatalog(false).catch(() => {})
      }, 300_000)
      if (typeof quotaTimer.unref === 'function') quotaTimer.unref()
      if (typeof catalogTimer.unref === 'function') catalogTimer.unref()
      // 30 秒一拍：先看有没有跨天（跨天就把所有 Key 重算一遍额度），再落额度地板。
      const floorTimer = setInterval(() => {
        checkDay()
        sweepQuotaFloor()
      }, 30_000)
      if (typeof floorTimer.unref === 'function') floorTimer.unref()
      onDispose(() => {
        clearInterval(quotaTimer)
        clearInterval(catalogTimer)
        clearInterval(floorTimer)
      })
    })
    .catch((error) => logger?.warn?.(`modelscope-pool: 初始化失败 ${String(error?.message ?? error)}`))

  try {
    ctx.on?.('dispose', () => {
      for (const fn of cleanups.splice(0)) {
        try {
          fn()
        } catch {}
      }
    })
  } catch {}

  // 注册成 DSH 的模型供应商：模型页直接列出池里的模型，选中就能对话。
  ctx.inject(['llm'], (llmCtx) => {
    started
      .then(async () => {
        const entryId = (() => {
          const id = llmCtx?.fiber?.entry?.options?.id
          return typeof id === 'string' && id.length > 0 ? id : name
        })()
        const ok = await registerPoolProvider(llmCtx, {
          providerId: 'modelscope-pool-magic',
          displayName: makeT()('poolTitle'),
          entryId,
          getPort: () => proxy?.port ?? 0,
          getKey: () => config.apiKey,
          getModels: () => visibleModels().map((entry) => entry.id),
          getEntries: () => visibleModels(),
          logger,
        })
        providerState = {
          registered: ok === 'declared' ? true : ok,
          declared: ok === 'declared',
          error: ok ? '' : (globalThis.__poolProviderError ?? '宿主缺少 llm 服务或 pi-ai 不可用'),
        }
        try {
          globalThis.__poolEntry = {
            entryId,
            runtimeConfig: typeof llmCtx?.fiber?.runtime?.Config,
            namespaces: (() => {
              try {
                return (llmCtx.get?.('settings')?.describe?.() ?? []).map((row) => row.ns)
              } catch {
                return null
              }
            })(),
          }
          globalThis.__poolDirectory = {
            declared: llmCtx.llm.listConfigurableProviders?.() ?? null,
            routes: llmCtx.llm.listProviders?.() ?? null,
          }
        } catch (error) {
          globalThis.__poolEntry = {
            entryId,
            runtimeConfig: typeof llmCtx?.fiber?.runtime?.Config,
            namespaces: (() => {
              try {
                return (llmCtx.get?.('settings')?.describe?.() ?? []).map((row) => row.ns)
              } catch {
                return null
              }
            })(),
          }
          globalThis.__poolDirectory = { error: String(error?.message ?? error) }
        }
        if (ok) logger?.info?.('modelscope-pool: 已注册模型供应商「魔搭 Key 池」')
      })
      .catch((error) => logger?.warn?.(`modelscope-pool: 供应商注册失败 ${String(error?.message ?? error)}`))
  })

  // 真正的网关只在引擎里起（检查器没有 webServer，也不会占端口）。
  // 网页版 / 桌面版：原生面板只在 dsh-go 里出现，这里补一个同源管理页。
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx?.webServer
    if (webServer && typeof webServer.register === 'function') {
      const getState = () => {
        const status = pool ? pool.status() : { total: 0, available: 0, cooling: 0, keys: [] }
        const ids = status.keys.map((k) => k.id)
        const sum = quota ? quota.sum(ids) : { available: 0, known: 0 }
        const mf = magicFigures(status, sum)
        const total = mf.total
        const left = mf.left
        return {
          total: status.total,
          available: status.available,
          cooling: status.cooling,
          magic: { total, left, used: Math.max(0, total - left) },
          injected: overlayInjects,
          model: String(config.model ?? ''),
          lastKey: (pool && pool.lastKeyId) || '',
          lastModel: (pool && pool.lastModel) || '',
          lastAt: (pool && pool.lastAt) || 0,
          models: (catalog?.entries ?? [])
            .filter((entry) => isChatModel(entry.id))
            .map((entry) => ({ id: entry.id, name: entry.name || entry.id, regions: entry.regions ?? [] })),
          keys: status.keys.map((k) => {
            const state = quota?.cached(k.id)
            return {
              id: k.id,
              masked: k.masked,
              region: k.region,
              state: k.state,
              reason: k.reason ?? '',
              manual: Boolean(k.manual),
              untilAt: k.untilAt ?? 0,
              used: k.used ?? 0,
              tested: Boolean(pool?.probedToday?.(k.id)),
              quota: state?.ok
                ? { ok: true, available: state.available, total: state.total, frozen: state.frozen }
                : { ok: false, available: 0, total: 0, frozen: 0, error: state?.error ?? '' },
            }
          }),
        }
      }

      const doAction = async (action, payload) => {
        const id = String(payload?.id ?? '')
        const after = () => {
          refreshPanel()
          refreshStrip()
        }
        switch (action) {
          case 'refresh': {
            await refreshQuota(true)
            const queued = probeStale()
            await refreshCatalog(true)
            after()
            return queued > 0 ? makeT()('toastQueuedProbe', { n: queued }) : makeT()('toastQuotaUpdated')
          }
          case 'test': {
            // 网页版「测试」= 重置 → 最小请求探针 → 查余额 → 更新，和面板按钮同一套逻辑。
            const t = makeT()
            const keys = pool ? [...pool.keys] : []
            if (keys.length === 0) return t('toastNoKeys')
            let ok = 0
            let low = 0
            let bad = 0
            let unknown = 0
            for (const [i, key] of keys.entries()) {
              let state
              try {
                state = await probeOne(key.id)
              } catch {
                state = undefined
              }
              if (!state?.probe?.settled) unknown++
              else if (!state.ok) bad++
              else if (state.available < QUOTA_FLOOR) low++
              else ok++
              if (i + 1 < keys.length) await sleep(PROBE_GAP_MS)
            }
            after()
            return [
              t('toastProbed', { n: keys.length }),
              t('partOk', { ok, total: keys.length }),
              low > 0 ? t('partShort', { n: low }) : '',
              bad > 0 ? t('partInvalid', { n: bad }) : '',
              unknown > 0 ? t('partUnknown', { n: unknown }) : '',
            ]
              .filter(Boolean)
              .join(' · ')
          }
          case 'restoreAll':
            return probeAll()
          case 'disable':
            if (!id) return makeT()('toastNoKeyId')
            pool.disable(id, '手动禁用')
            router.clearKey?.(id)
            after()
            return makeT()('toastDisabled', { id })
          case 'stop':
            if (!id) return makeT()('toastNoKeyId')
            pool.stop(id, '手动停用', nextQuotaResetAt())
            router.clearKey?.(id)
            after()
            return makeT()('toastStopped', { id })
          case 'restore': {
            if (!id) return makeT()('toastNoKeyId')
            const state = await probeOne(id)
            after()
            if (!state) return makeT()('toastNoKeyId')
            if (!state.probe?.settled) return makeT()('toastProbeUnknown', { id })
            if (!state.ok) return makeT()('toastInvalidOne', { id })
            if (state.available < QUOTA_FLOOR) return makeT()('toastStopped', { id })
            return makeT()('toastProbedOne', { id, left: state.available })
          }
          case 'remove':
            if (!id) return makeT()('toastNoKeyId')
            await pool.remove(id)
            quota?.forget?.(id)
            after()
            return makeT()('toastDeleted', { id })
          case 'add': {
            const result = await addKey(String(payload?.value ?? ''), undefined)
            return result?.toast ?? makeT()('toastNoNew')
          }
          case 'setModel': {
            const ok = await selectModel(String(payload?.value ?? ''))
            return ok ? makeT()('toastModelSet', { model: payload.value }) : makeT()('toastModelBad')
          }
          default:
            throw new Error(`unknown action ${action}`)
        }
      }

      try {
        ctx.effect(() =>
  registerWebAdmin(webServer, {
    getState,
    doAction,
    // 导出备份：直接读盘上的 keys.json / config.json（含明文 Key，只走 loopback）
    getExport: async () => {
      const read = async (f) => {
        try {
          return JSON.parse(await readFile(join(dir, f), 'utf8'))
        } catch {
          return null
        }
      }
      return {
        ok: true,
        exportedAt: new Date().toISOString(),
        dir,
        config: await read('config.json'),
        keys: await read('keys.json'),
      }
    },
    // 导入备份：magic-pool-backup-*.json、keys.json、纯文本 Key 列表都能吃
    doImport: async (payload) => {
      const tokens = [...new Set(collectTokens(payload))]
      if (tokens.length === 0) return { ok: false, message: makeT()('toastNotMs') }
      const result = await addKey(tokens.join('\n'))
      refreshPanel()
      refreshStrip()
      return { ok: true, message: result?.toast ?? '', count: tokens.length }
    },
    logger,
  }),
)
        logger?.info?.(`modelscope-pool: 网页/桌面端管理页 ${WEB_ADMIN_PATH}`)
      } catch (error) {
        logger?.warn?.(`modelscope-pool: 管理页注册失败 ${String(error?.message ?? error)}`)
      }
    }

    let overlayInjects = 0
    // 界面半并进同一个包：往宿主页面注入状态条脚本（圆标 / 管理面板）。
    // 走 webserver 的 index-inject 钩子，不依赖客户端模块系统；改完 overlay.js 刷新窗口即可生效。
    try {
      const overlayFile = new URL('./overlay.js', import.meta.url)
      webCtx.on('webserver/index-inject', (table) => {
          try {
            const text = readFileSync(overlayFile, 'utf8')
            if (text) {
              overlayInjects += 1
              table.push({ kind: 'script', placement: 'body', text })
            }
          } catch (error) {
            logger?.warn?.(`modelscope-pool: 状态条脚本读取失败 ${String(error?.message ?? error)}`)
          }
        })
      logger?.info?.('modelscope-pool: 界面状态条已并包注入')
    } catch (error) {
      logger?.warn?.(`modelscope-pool: 状态条注入失败 ${String(error?.message ?? error)}`)
    }

    ready
      .then(async () => {
        proxy = createProxy({
          pool,
          config,
          router,
          logger,
          hooks: {
            provider: () => ({
              ...providerState,
              directory: globalThis.__poolDirectory ?? null,
              entry: globalThis.__poolEntry ?? null,
              probe: globalThis.__poolRuntimeProbe ?? null,
              models: (catalog?.ids ?? []).filter((id) => isChatModel(id)).length,
              endpoint: endpoint(),
              provider: 'modelscope-pool-magic',
              routing: router.snapshot(),
            }),
            quotaSuspect: (id, secret) => requeueQuota(id, secret),
            selected: () => String(config.model ?? ''),
            setModel: (model) => selectModel(model),
            models: async (force) => catalog.list({ force }),
            resolveModel: (name) => catalog?.resolve(name)?.id ?? '',
            modelFor: (name, region) => catalog?.modelFor(name, region) ?? '',
            balance: async (force) => {
              const entries = pool.keys.map((k) => ({ id: k.id, key: k.key, region: k.region }))
              const rows = await quota.refresh(entries, { force })
              return rows.map((row) => ({
                id: row.id,
                ok: Boolean(row.state?.ok),
                available: row.state?.ok ? row.state.available : 0,
                total: row.state?.ok ? row.state.total : 0,
                frozen: row.state?.ok ? row.state.frozen : 0,
                error: row.state?.ok ? undefined : row.state?.error,
              }))
            },
          },
        })
        const port = await proxy.listen()
        markStarted(port)
        logger?.info?.(`modelscope-pool: 本地网关 http://127.0.0.1:${port}/v1（${pool.keys.length} 个 Key）`)
        refreshPanel()
        refreshStrip()
      })
      .catch((error) => {
        markStarted(0)
        logger?.warn?.(`modelscope-pool: 网关启动失败 ${String(error?.message ?? error)}`)
      })
    onDispose(() => {
      proxy?.close().catch(() => {})
      proxy = undefined
    })
  })
}

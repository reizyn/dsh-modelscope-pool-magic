// 魔搭「魔粒」额度查询：只读接口，查额度本身不扣额度。
// 这个接口会真正校验令牌（/v1/models 是公开的，拿它验 Key 等于没验），
// 而且国际版和国内版的令牌互不通用，所以「哪个站点返回 200」就等于认出了 Key 属于哪个版本。
export const REGIONS = {
  ai: {
    id: 'ai',
    label: '国际版',
    site: 'modelscope.ai',
    balance: 'https://modelscope.ai/openapi/v1/magicubes/balance',
    inference: 'https://api-inference.modelscope.ai/v1',
  },
  cn: {
    id: 'cn',
    label: '国内版',
    site: 'modelscope.cn',
    balance: 'https://modelscope.cn/openapi/v1/magicubes/balance',
    inference: 'https://api-inference.modelscope.cn/v1',
  },
}
const REGION_ORDER = ['ai', 'cn']
const BALANCE_URLS = REGION_ORDER.map((r) => REGIONS[r].balance)

// 一次刷 95 个 Key 的额度时别全并发，免得额度接口自己把我们限流（那也是一种 429）。
const CONCURRENCY = 6

/**
 * 探针：魔搭的当日免费魔粒是「懒结算」的。
 *
 * 实测（2026-12）：Key 当天还没真跑过一次推理时，余额接口一律回 0；跑过之后
 * 才把当日额度结算上去（0 → 198，那一次 1 token 的补全扣 2）。所以读到的 0
 * 有两种含义——今天真用完了，或者当天额度还没结算——不能直接判死。
 * 顺序固定：先拿最小请求探一次，再查余额，那时读到的才是真数。
 */
const PROBE_TIMEOUT_MS = 30_000
/** 探针模型必须在该站点真有 provider，否则 400 `has no provider supported`，探了等于没探。 */
const PROBE_MODELS = ['deepseek-ai/DeepSeek-V4.1-Flash-1017', 'deepseek-ai/DeepSeek-V4.1-Flash']
/** 模型不认：换下一个候选，别记到 Key 头上。 */
const modelMiss = (status, message) =>
  (status === 400 && /no provider supported|not supported/i.test(message)) ||
  (status === 404 && /not exist|no access/i.test(message))
/** 额度类：Key 是活的，只是今天确实没额度了。 */
const outOfQuota = (status, message) =>
  status === 402 || /quota|balance (?:is )?not enough|insufficient|exceed/i.test(message)

export function createQuotaBook({ ttlMs = 60_000, timeoutMs = 12_000, logger } = {}) {
  const cache = new Map() // keyId -> { at, state }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  /** 429 是「问得太急」，不是 Key 坏了：退让重试，别把好 Key 判死。 */
  async function ask(url, secret) {
    let last
    for (let i = 0; i < 3; i++) {
      if (i > 0) await sleep(600 * i * (1 + Math.random()))
      try {
        const res = await fetch(url, {
          headers: { authorization: `Bearer ${secret}`, accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        })
        const body = await res.json().catch(() => undefined)
        if (res.ok && body?.success !== false) {
          const data = body?.data ?? {}
          return {
            ok: true,
            available: Number(data.available_balance ?? data.total_balance ?? 0),
            total: Number(data.total_balance ?? data.available_balance ?? 0),
            frozen: Number(data.frozen_amount ?? 0),
            at: Date.now(),
          }
        }
        last = {
          status: res.status,
          error: String(body?.message ?? body?.code ?? `HTTP ${res.status}`).slice(0, 40),
        }
        if (res.status !== 429 && res.status !== 503) break
      } catch (error) {
        last = { status: 0, error: String(error?.cause?.code ?? error?.message ?? error).slice(0, 40) }
      }
    }
    return { ok: false, ...last }
  }

  /**
   * 查一个 Key 的额度，顺便认出它的版本。
   * preferred 是已知版本；先按它试，认不出再试另一个站点。
   */
  async function fetchOne(secret, preferred) {
    const order = preferred && REGIONS[preferred] ? [preferred, ...REGION_ORDER.filter((r) => r !== preferred)] : REGION_ORDER
    const attempts = []
    for (const region of order) {
      const info = REGIONS[region]
      const state = await ask(info.balance, secret)
      if (state.ok) return { ...state, region }
      attempts.push(`${info.site}: ${state.error}`)
      // 401/403 才说明「这个版本不认这个令牌」，值得换版本再试；
      // 429/网络问题换版本也没用，直接记下。
      if (state.status !== 401 && state.status !== 403) break
    }
    return { ok: false, error: attempts.join(' | ').slice(0, 150), at: Date.now() }
  }

  /** 一次 1 token 的补全：只要「跑通了」这一个事实，返回值全是给判定用的。 */
  async function complete(base, secret, model) {
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 1,
          stream: false,
          temperature: 0,
        }),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      const text = await res.text().catch(() => '')
      let body
      try {
        body = JSON.parse(text)
      } catch {}
      const message = String(body?.error?.message ?? body?.message ?? text ?? '').slice(0, 120)
      return { status: res.status, message }
    } catch (error) {
      return { status: 0, message: String(error?.cause?.code ?? error?.message ?? error).slice(0, 80) }
    }
  }

  /**
   * 用最小请求把当天的额度「跑」出来。
   * 三类结论，调用方据此决定恢复、停用，还是原样不动：
   *   settled=true      真跑通了，余额现在可信
   *   ok=false          令牌无效（401，或 403 且不是额度问题）
   *   !settled && ok    这次没结论（429 / 5xx / 网络 / 模型不对），别改 Key 状态
   */
  async function probe(secret, { region, models } = {}) {
    const order =
      region && REGIONS[region] ? [region, ...REGION_ORDER.filter((r) => r !== region)] : REGION_ORDER
    const candidates = [...(Array.isArray(models) ? models : []), ...PROBE_MODELS]
    const list = [...new Set(candidates.map((m) => String(m ?? '').trim()).filter(Boolean))]
    for (const r of order) {
      const base = String(REGIONS[r].inference ?? '').replace(/\/+$/, '')
      if (!base) continue
      for (const model of list.slice(0, 4)) {
        const attempt = await complete(base, secret, model)
        const head = { status: attempt.status, region: r, model, error: attempt.message }
        // 200 时不回显上游响应体：那里面是补全内容，不是错误信息。
        if (attempt.status === 200) return { ok: true, settled: true, ...head, error: '' }
        if (outOfQuota(attempt.status, attempt.message)) return { ok: true, settled: false, ...head }
        if (attempt.status === 401 || attempt.status === 403) return { ok: false, settled: false, ...head }
        // 400/404 说模型不对：换下一个候选再探；其余（429/5xx/网络）当作没结论。
        if (!modelMiss(attempt.status, attempt.message)) return { ok: true, settled: false, ...head }
      }
    }
    return { ok: true, settled: false, modelMiss: true, status: 0, error: '没有可用的探针模型' }
  }

  return {
    /** 只要缓存，不联网（界面每秒重绘时用）。 */
    cached(id) {
      return cache.get(id)?.state
    },
    /**
     * 测试 + 查询：探一次，再用探出来的站点查余额，得到的才是结算后的真数。
     * 重置（清冷却）由调用方做，这里只管这两步。
     */
    async probeThenFetch(id, { key, region, models } = {}) {
      const p = await probe(key, { region, models })
      const state = await fetchOne(key, region || p.region)
      const merged = { ...state, probe: p }
      if (id) cache.set(id, { at: Date.now(), state: merged })
      if (!merged.ok) logger?.warn?.(`modelscope-pool: ${id} 探针后额度仍查不到（${merged.error}）`)
      return merged
    },
    /** 单纯探一次（不查余额）：给「只想知道这把 Key 还活着没」的场合用。 */
    probe,
    /** 全部 Key 的可用额度之和；没查到的按 0 计。 */
    sum(ids) {
      let available = 0
      let known = 0
      for (const id of ids) {
        const state = cache.get(id)?.state
        if (state?.ok) {
          available += state.available
          known++
        }
      }
      return { available, known }
    },
    async refresh(entries, { force = false } = {}) {
      const now = Date.now()
      const jobs = []
      for (const entry of entries) {
        const hit = cache.get(entry.id)
        if (!force && hit && now - hit.at < ttlMs) continue
        jobs.push(() =>
          fetchOne(entry.key, entry.region).then((state) => {
            cache.set(entry.id, { at: Date.now(), state })
            if (!state.ok) logger?.warn?.(`modelscope-pool: key ${entry.id} 额度查询失败（${state.error}）`)
            return state
          }),
        )
      }
      for (let i = 0; i < jobs.length; i += CONCURRENCY) {
        await Promise.all(jobs.slice(i, i + CONCURRENCY).map((job) => job()))
        if (i + CONCURRENCY < jobs.length) await sleep(250)
      }
      return entries.map((entry) => ({ id: entry.id, state: cache.get(entry.id)?.state }))
    },

    /** 单个 Key 的额度：refresh 的窄版本，429 之后重试查询时用。 */
    async refreshOne(id, secret, { force = false } = {}) {
      const [row] = await this.refresh([{ id, key: secret }], { force })
      return row?.state
    },
    forget(id) {
      cache.delete(id)
    },
  }
}

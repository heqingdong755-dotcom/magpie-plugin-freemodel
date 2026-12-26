import { randomUUID } from "node:crypto"

const LOTTERY_PATH = "/api/v1/user/points/lottery"
const MAX_DAILY_DRAWS = 100
const DRAW_COST = 10

function number(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function unwrap(response) {
  if (!response?.ok || response.json !== true) {
    throw new Error(response?.message || `Lottery request failed (${response?.status ?? "?"})`)
  }
  return response.data ?? {}
}

function normalizeStatus(data) {
  const points = number(data.points ?? data.balance ?? data.user_points ?? data.balance)
  const used = number(data.used)
  const cap = Math.min(MAX_DAILY_DRAWS, number(data.daily_limit) ?? MAX_DAILY_DRAWS)
  return { raw: data, requestId: undefined, revision: data.revision, points,
    dailyRemaining: used === undefined ? undefined : Math.max(0, cap - used), used, cap,
    cost: number(data.cost) ?? DRAW_COST,
    history: Array.isArray(data.history) ? data.history : [],
    enabled: data.enabled === true,
  }
}

export function createArboxLottery({ baseUrl, token, userAgent, request, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const origin = String(baseUrl).replace(/\/+$/, "")
  if (!token) throw new Error("Arbox web session token is required")

  async function call(method, path, body) {
    const headers = { Accept: "application/json", Authorization: `Bearer ${token}` }
    if (userAgent) headers["User-Agent"] = userAgent
    if (body !== undefined) headers["Content-Type"] = "application/json"
    const response = await request(`${origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
    })
    const text = await response.text()
    let parsed
    try { parsed = JSON.parse(text) } catch { parsed = undefined }
    const payload = parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed
    return unwrap({ ok: response.ok, json: parsed !== undefined, status: response.status, ...(parsed || {}), data: payload })
  }

  async function query() {
    return normalizeStatus(await call("GET", LOTTERY_PATH))
  }

  async function draw(kind = "single") {
    if (kind !== "single" && kind !== "ten") throw new Error("kind must be single or ten")
    const before = await query()
    if (!before.enabled) return { status: before, skipped: "lottery_disabled" }
    if (!Number.isFinite(before.points) || !Number.isFinite(before.revision) || !Number.isFinite(before.used)) throw new Error("抽奖状态缺少有效的积分、次数或 revision，已安全停止")
    const cost = kind === "ten" ? DRAW_COST * 10 : DRAW_COST
    if (before.points !== undefined && before.points < cost) return { status: before, skipped: "insufficient_points" }
    if (before.dailyRemaining !== undefined && before.dailyRemaining < (kind === "ten" ? 10 : 1)) return { status: before, skipped: "daily_limit" }
    if (before.revision === undefined) throw new Error("Lottery status did not provide revision")
    const requestId = randomUUID()
    const path = kind === "ten" ? `${LOTTERY_PATH}/batch` : LOTTERY_PATH
    let posted
    try {
      posted = await call("POST", path, { request_id: requestId, revision: before.revision })
    } catch (error) {
      const after = await query().catch(() => undefined)
      const claimed = after?.history.some(row => row.request_id === requestId)
      return { status: after || before, uncertain: !claimed, result: claimed ? after.history.find(row => row.request_id === requestId) : undefined, error: String(error?.message || error) }
    }
    const after = await query()
    const records = after.history.filter(row => row.request_id === requestId)
    if (!records.length) return { status: after, uncertain: true, error: "已提交但历史记录未确认；为避免重复扣分已停止" }
    const reward = records.reduce((sum, row) => sum + (number(row.reward) ?? 0), 0)
    const totalCost = records.reduce((sum, row) => sum + (number(row.cost) ?? 0), 0)
    return { status: after, records, result: { reward, cost: totalCost, draws: records.length }, response: posted }
  }

  async function run({ kind = "max", maxDraws = MAX_DAILY_DRAWS, delayMs = 250 } = {}) {
    if (kind === "max") {
      const results = []
      let draws = 0
      const initial = await query()
      while (draws < Math.min(MAX_DAILY_DRAWS, maxDraws)) {
        const state = await query()
        const slots = Math.min(MAX_DAILY_DRAWS - draws, state.dailyRemaining ?? MAX_DAILY_DRAWS - draws)
        if (slots < 1) break
        const batch = slots >= 10 && (state.points === undefined || state.points >= 100)
        const result = await draw(batch ? "ten" : "single")
        results.push(result)
        if (result.skipped || result.uncertain) break
        draws += batch ? 10 : 1
        if (delayMs > 0) await sleep(delayMs)
      }
      const final = await query()
      const wonPoints = results.reduce((sum, item) => sum + (number(item.result?.reward) ?? 0), 0)
      return { kind: "max", requested: Math.min(MAX_DAILY_DRAWS, maxDraws), draws, wonPoints, initial, results, final }
    }
    const limit = Math.min(MAX_DAILY_DRAWS, Math.max(0, Math.floor(number(maxDraws) || 0)))
    const results = []
    let draws = 0
    while (draws < limit) {
      const result = await draw(kind)
      results.push(result)
      if (result.skipped || result.uncertain) break
      draws += kind === "ten" ? 10 : 1
      if (draws < limit && delayMs > 0) await sleep(delayMs)
    }
    return { kind, requested: limit, draws, results, final: await query() }
  }

  return { query, draw, run, maxDailyDraws: MAX_DAILY_DRAWS, drawCost: DRAW_COST }
}

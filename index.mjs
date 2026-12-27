
// magpie / OpenCode provider plugin: Xingchi (api.xingchiapi.com)、
// ChatflowsAI (ai.chatflowsai.com) 与 OmniAI (sub.omniai.cc)
//
// 三个网关特性必须在这里处理：
//
// 1) UA 白名单：网关按 User-Agent 的第一段（"/" 之前）判定客户端，只放行
//    真实的编程客户端；Bun 默认发 "Bun/x.y.z"，会被 client_not_allowed 拒绝。
//    chat 请求的 UA 统一交给 ua-switcher 插件注入，本插件不再改写、也不再做
//    403 回退重试。模型目录、工具探测与面板登录/余额/签到不走 chat.headers
//    钩子，这些直发请求统一由本插件带上 Codex CLI 同款 UA（ua.mjs）；面板
//    类请求可用 options.userAgent 覆盖为其他预设名或完整 UA。
//
// 2) 协议：网关不支持 Responses 的 store / previous_response_id 链式
//    （previous_response_id is not available for this user），并且会把
//    input 数组里的 system / developer 角色丢掉——只发这些角色时上游会报
//    "One of input or previous_response_id ... must be provided"。
//    因此这里强制 store:false、删掉 previous_response_id，并把 system/developer
//    消息提升成 instructions。
//
// 3) 每日签到：签到不在网关的 /v1 下，而在面板的 /api/v1 下，且用网页登录的
//    JWT 鉴权（不是 API key）。面板登录本身被 Cloudflare Turnstile 守着，
//    无法程序化登录，只能由用户从浏览器里复制令牌过来（见下面的「网页令牌」）。

import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { dirname, join as joinPath } from "node:path"
import { fileURLToPath } from "node:url"

import { openBrowserSession, openFreeggGithubLogin, captureJarvisAISession, captureTwelveZXSession } from "./browser.mjs"
import { countResponsesModelTurns, countUserInputs, isPersonalUserInput, packResponsesHistory } from "./history.mjs"
import { createTurnLimitCache, isTurnLimit, parseTurnFeedback, turnLimitScope } from "./turn-limits.mjs"
import { inspectStreamTurnLimit } from "./stream-limits.mjs"
import { SITES, resolveSite, siteAccount } from "./sites.mjs"
import { createFreeggPlugin } from "./freegg.mjs"
import { createJarvisAIPlugin } from "./jarvisai.mjs"
import { createTwelveZXPlugin } from "./twelvezx.mjs"
import { cyberPolicyResponse } from "./cyber-policy.mjs"
import { CODEX_FINGERPRINT_HEADERS, resolveBlindUserAgent } from "./ua.mjs"
import { createArboxLottery } from "./arbox-lottery.mjs"

const BASE_URL = SITES.xingchi.baseUrl
const OPENMINDS_ORIGIN = new URL(SITES.openminds.panelSite).origin
const YONGHE_ORIGIN = new URL(SITES.yonghe.panelSite).origin
const ARCA_ORIGIN = new URL(SITES.arcabox.panelSite).origin
const WUXIAN_ORIGIN = new URL(SITES.wuxiankeneng.panelSite).origin
const MELON_API_ORIGIN = new URL(SITES.melon.baseUrl).origin

// 文本模型的静态兜底清单（网关另有 gpt-image-* 图片模型，其生图接口对本账号未开通，故不暴露）。
// context/output 取上游模型目录（https://models.dev/api.json，2026-11-20）中的总上下文/输出值。
// GPT-6.1 Sol 按用户指定使用模型 API 规格 1050000/128000；星驰该 Key 的 Codex 清单
// 单独报告默认 500000、最大 872000。gpt-6 是 gpt-6-astra 的别名；codex-auto-review
// 没有目录记录，保留 128000/32768 通用兜底。
//
// 这份清单只是兜底：登录后 provider.models 钩子会拉网关的实时清单，并逐个实测
// 模型能不能带工具调用（见 probeToolSupport）。网关按模型分上游账号池，池子会变
// （同一个模型昨天不支持工具、今天支持），所以能力不能写死在清单里。
const MODELS = {
  "gpt-5.6": { name: "GPT-5.6", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-terra": { name: "GPT-5.6 Terra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-luna": { name: "GPT-5.6 Luna", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6": { name: "GPT-6", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-sol": { name: "GPT-6 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-luna": { name: "GPT-6 Luna", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-astra": { name: "GPT-6 Astra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.3-astra": { name: "GPT-6.3 Astra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max", "persistent"] },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.1-terra": { name: "GPT-6.1 Terra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.5": { name: "GPT-5.5", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.4": { name: "GPT-5.4", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.4-mini": { name: "GPT-5.4 Mini", context: 400000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.3-codex-spark": { name: "GPT-5.3 Codex Spark", context: 128000, output: 32000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.2": { name: "GPT-5.2", context: 400000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "codex-auto-review": { name: "Codex Auto Review", context: 128000, output: 32768, efforts: ["low", "medium", "high", "xhigh", "max"] },
}

const CLAUDE_OPUS_MODELS = {
  "claude-opus-4-8": { name: "Claude Opus 4.8", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "claude-opus-5": { name: "Claude Opus 5", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "claude-opus-5-5": { name: "Claude Opus 5.5", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
}

function liveModelLimit(id) {
  const spec = CLAUDE_OPUS_MODELS[id]
  return spec
    ? { context: spec.context, output: spec.output }
    : { context: 128000, output: 32768 }
}

function isClaudeModel(id) {
  return typeof id === "string" && id.startsWith("claude-")
}

// 星驰只放行系统提示里带 Claude Code 身份的 Claude 请求（实测：UA 和请求头都不看）。
// 调用方没有带时补在最前面；真 Claude Code 已经带了，原样不动。
const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const CLAUDE_CODE_IDENTITY_PATTERN = /You are Claude Code, Anthropic's official CLI for Claude|built on Anthropic's Claude Agent SDK/

function withClaudeCodeIdentity(body) {
  const prepend = value => {
    if (typeof value === "string" && value) return `${CLAUDE_CODE_IDENTITY}\n\n${value}`
    if (Array.isArray(value)) return [{ type: "text", text: CLAUDE_CODE_IDENTITY }, ...value]
    return CLAUDE_CODE_IDENTITY
  }
  const field = "input" in body ? "instructions" : Array.isArray(body.messages) ? "system" : null
  if (!field || CLAUDE_CODE_IDENTITY_PATTERN.test(JSON.stringify(body[field] ?? ""))) return body
  return { ...body, [field]: prepend(body[field]) }
}

function modelDisplayName(id, upstreamName) {
  const name = MODELS[id]?.name ?? upstreamName
  if (name && name !== id) return name
  const match = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/.exec(id)
  if (!match) return id
  const [, family, major, minor] = match
  return `Claude ${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`
}

// ---- 面板 API（每日签到） -----------------------------------------------
//
// 面板 API 与网关同主机，但挂在 /api/v1 下：
//
//   GET  /api/v1/user/checkin
//        -> { enabled, claimed_today, amount, total_count, total_amount }
//   POST /api/v1/user/checkin
//        -> { status: { ...同上 }, amount }
//   重复领取时返回 { code, message, reason: "CHECKIN_ALREADY_CLAIMED" }
//
// 鉴权用的是网页登录的 JWT（jwt_auth 中间件），API key 会被判成
// INVALID_TOKEN。面板登录本身被 Cloudflare Turnstile 挡着
// （POST /api/v1/auth/login 不带 turnstile_token 时返回
//  "turnstile verification failed"），没法程序化登录，所以令牌由用户从
// 浏览器 localStorage 里复制过来。
const PANEL_PREFIX = "/api/v1"

// 网关地址是 https://host/v1，面板地址是 https://host/api/v1。
function panelBaseFrom(baseUrl) {
  const trimmed = String(baseUrl ?? "").replace(/\/+$/, "")
  if (!trimmed) return ""
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed
}

// Credentials may only be added to requests sent to the configured gateway.
// The SDK passes the request URL through to this loader, so treating an
// arbitrary caller-supplied URL as trusted would leak the account key.
function sameOriginAsBase(input, baseUrl) {
  try {
    const target = new URL(input?.url ?? String(input), String(baseUrl))
    const configured = new URL(String(baseUrl))
    return target.origin === configured.origin
  } catch {
    return false
  }
}

function panelUrl(panelBase, path) {
  return `${String(panelBase).replace(/\/+$/, "")}${PANEL_PREFIX}${path}`
}

// 自定义页面（如 /checkin/）的接口直接挂在站点根下，不带 /api/v1 前缀。
function panelApiUrl(panelBase, path) {
  return `${String(panelBase).replace(/\/+$/, "")}${path}`
}

// 面板响应统一包一层 { code: 0, message: "success", data: {...} }，
// 错误则是 { code, message, reason? }。这里统一拆成 { status, ok, data, reason, message }。
async function requestPanelUrl(url, options = {}) {
  const { token, method = "GET", body, ua, signal, redirect = "follow" } = options
  const headers = { accept: "application/json", ...CODEX_FINGERPRINT_HEADERS }
  if (token) headers.authorization = `Bearer ${token}`
  if (ua) headers["user-agent"] = ua
  const target = new URL(url)
  // 雍和AI、方舟Ai、无限可能的面板网关要求带个人面板请求头；续期请求不算面板 UI 请求。
  // 其余现有调用都是面板 UI 路径。
  const panelUi = target.origin === OPENMINDS_ORIGIN ||
    target.origin === ARCA_ORIGIN ||
    target.origin === WUXIAN_ORIGIN ||
    (target.origin === YONGHE_ORIGIN && target.pathname !== "/api/v1/auth/refresh")
  if (panelUi && target.pathname.startsWith("/api/v1/")) {
    headers["X-User-UI-Request"] = "1"
  }
  if (body !== undefined) headers["content-type"] = "application/json"

  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect,
    // 面板挂了就当没有，不能把宿主的额度查询一起拖死
    signal: signal ?? AbortSignal.timeout(10000),
  })

  const text = await res.text()
  let parsed
  let json = false
  try {
    parsed = JSON.parse(text)
    json = parsed !== null && typeof parsed === "object"
  } catch {
    parsed = undefined
    // 有些面板操作成功时只回 204 / 空白体；这仍是成功响应，HTML/WAF 页面不是。
    if (text.trim() === "" && res.ok) json = true
  }
  const payload =
    parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed

  return {
    status: res.status,
    ok: res.ok,
    json,
    code: parsed?.code,
    data: payload,
    success: json ? parsed.success : undefined,
    reason: parsed && typeof parsed === "object" ? parsed.reason : undefined,
    message: parsed && typeof parsed === "object" ? parsed.message : undefined,
  }
}

function panelSucceeded(state) {
  return Boolean(
    state?.ok &&
    state.json === true &&
    state.success !== false &&
    (state.code === undefined || state.code === 0),
  )
}

async function panelRequest(panelBase, path, options = {}) {
  return requestPanelUrl(panelUrl(panelBase, path), options)
}

async function panelApiRequest(panelBase, path, options = {}) {
  return requestPanelUrl(panelApiUrl(panelBase, path), options)
}

// 星驰用面板自带的 /user/checkin；ChatflowsAI/OmniAI 用自定义签到页的
// /api/checkin 系列；Apifuli/Apikey Casa 用面板里的 /redeem/checkin；
// 轻享AI 用新版 Sub2API 的 /check-in 系列；雍和AI 用签到悬浮组件接口。
function checkinMode(site) {
  const style = site?.checkin?.style
  return style === "custom" || style === "widget" || style === "redeem" || style === "signin" || style === "claim" || style === "arcabox-points" ? style : "panel"
}

function checkinStatusPath(site, mode) {
  if (mode === "custom" || mode === "widget" || mode === "signin" || mode === "claim" || mode === "arcabox-points") return site.checkin.statusPath
  if (mode === "redeem") return `${site.checkin.statusPath}?month=${beijingMonth()}&page=1&page_size=1`
  return "/user/checkin"
}

function beijingMonth() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit",
  }).formatToParts(new Date())
  const map = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return `${map.year}-${map.month}`
}

function beijingDay() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date())
  const map = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return `${map.year}-${map.month}-${map.day}`
}

function emailOf(auth) {
  return auth?.email ?? auth?.metadata?.email ?? auth?.metadata?.identityLabel
}

function panelTokenOf(auth) {
  return auth?.metadata?.accessToken ?? auth?.access ?? auth?.key ?? ""
}

function refreshTokenOf(auth) {
  return auth?.metadata?.refreshToken ?? auth?.refresh ?? ""
}

function parseRetrySeconds(message) {
  const match = String(message ?? "").match(/retry after\s+(\d+(?:\.\d+)?)\s*seconds?/i)
  return match ? Number(match[1]) : undefined
}

function contextField(value) {
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value
  if (!Number.isSafeInteger(number) || number < 0) throw new Error("上下文长度必须是非负整数")
  return number
}

function xingchiExpiry(auth) {
  const explicit = auth?.metadata?.accessExpiresAt
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) return explicit
  if (typeof explicit === "string" && /^\d+$/.test(explicit)) {
    const parsed = Number(explicit)
    return parsed < 1e12 ? parsed * 1000 : parsed
  }
  const token = auth?.metadata?.accessToken
  if (typeof token !== "string") return undefined
  const payload = token.split(".")[1]
  if (!payload) return undefined
  try {
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    return Number(json?.exp) * 1000 || undefined
  } catch {
    return undefined
  }
}

function xingchiRefreshTokenValid(auth) {
  const refresh = refreshTokenOf(auth)
  if (typeof refresh !== "string" || !refresh) return false
  const explicit = auth?.metadata?.refreshExpiresAt
  if (explicit === undefined || explicit === null || explicit === "") return true
  const raw = typeof explicit === "number" ? explicit : Number(explicit)
  if (!Number.isFinite(raw) || raw <= 0) return false
  const expiresAt = raw < 1e12 ? raw * 1000 : raw
  return expiresAt > Date.now()
}

function xingchiAccessTokenValid(auth) {
  const explicit = auth?.metadata?.accessExpiresAt
  if (explicit === undefined || explicit === null || explicit === "") return true
  const raw = typeof explicit === "number" ? explicit : Number(explicit)
  if (!Number.isFinite(raw) || raw <= 0) return false
  const expiresAt = raw < 1e12 ? raw * 1000 : raw
  return expiresAt > Date.now()
}

function readTokenFields(value) {
  if (typeof value !== "string") throw new Error("需要填写访问令牌")
  const input = value.trim()
  if (!input) throw new Error("需要填写访问令牌")
  if (!input.startsWith("{")) return { accessToken: input }
  let parsed
  try {
    parsed = JSON.parse(input)
  } catch {
    throw new Error("访问令牌格式错误；可填写单个 access_token 或 JSON")
  }
  const accessToken = String(parsed?.access_token ?? parsed?.accessToken ?? "").trim()
  const refreshToken = String(parsed?.refresh_token ?? parsed?.refreshToken ?? "").trim()
  if (!accessToken) throw new Error("JSON 里缺少 access_token")
  return { accessToken, refreshToken }
}

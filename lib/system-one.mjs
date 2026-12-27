// Provider-agnostic System One shadow-mode client. Shadow calls are telemetry only:
// they never alter routing selection, injection, dedupe, retry, or plugins.
const DEFAULTS = {
  enabled: false,
  endpoint: "",
  model: "",
  apiKeyEnv: "",
  timeoutMs: 800,
  maxCandidates: 5,
}
const API_KEY_ENV = /^[A-Z_][A-Z0-9_]{0,63}$/
const MAX_PROMPT_CHARS = 500
const MAX_ID_CHARS = 80
const MAX_DESCRIPTION_CHARS = 240
const MAX_MODEL_CHARS = 128
const MAX_TRACE_LABEL_CHARS = 64
const NONE_CRITERION = "No candidate skill clearly applies to the user request."
const SKILL_INSTRUCTIONS = "Select the single best matching skill ID for the user request, or none if no skill clearly applies."
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])
const MODEL_LABEL = /^[\w.:/@+-]{1,64}$/
export const MIN_SHADOW_CONFIDENCE = 0.5

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const isPlainObject = (value) =>
  isObject(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)

function intInRange(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback
  if (value < min || value > max) return fallback
  return value
}

function unitInterval(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null
  if (value < 0 || value > 1) return null
  return value
}

function sanitizeModel(value) {
  return typeof value === "string" && MODEL_LABEL.test(value) ? value : null
}

export function isSystemOneEndpoint(value) {
  if (typeof value !== "string") return false
  const text = value.trim()
  if (!text || /[\s\u0000-\u001f\u007f?#]/.test(text)) return false
  try {
    const url = new URL(text)
    if (!url.hostname || url.username || url.password || url.search || url.hash) return false
    if (url.protocol === "https:") return true
    if (url.protocol !== "http:") return false
    return LOCAL_HOSTS.has(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

export const isSystemOneUrl = isSystemOneEndpoint

export function deriveProviderLabel(endpoint) {
  if (!isSystemOneEndpoint(endpoint)) return null
  try {
    const hostname = new URL(endpoint.trim()).hostname.toLowerCase()
    if (LOCAL_HOSTS.has(hostname)) return "localhost"
    const label = hostname.replace(/[^a-z0-9.-]/g, "-").slice(0, MAX_TRACE_LABEL_CHARS)
    return /^[a-z0-9.-]+$/.test(label) ? label : null
  } catch {
    return null
  }
}

export function normalizeSystemOne(raw) {
  const input = isObject(raw) ? raw : {}
  const endpointText = typeof input.endpoint === "string" ? input.endpoint.trim() : ""
  const endpointOk = endpointText.length > 0 && isSystemOneEndpoint(endpointText)
  const modelText = typeof input.model === "string" ? input.model.trim() : ""
  const modelOk = modelText.length > 0 && modelText.length <= MAX_MODEL_CHARS &&
    !/[\s\u0000-\u001f\u007f]/.test(modelText)
  const envText = typeof input.apiKeyEnv === "string" ? input.apiKeyEnv.trim() : ""
  const apiKeyEnvOk = envText === "" || API_KEY_ENV.test(envText)
  return {
    enabled: input.enabled === true && endpointOk && modelOk && apiKeyEnvOk,
    endpoint: endpointOk ? endpointText : "",
    model: modelOk ? modelText : "",
    apiKeyEnv: apiKeyEnvOk ? envText : "",
    timeoutMs: intInRange(input.timeoutMs, DEFAULTS.timeoutMs, 100, 5000),
    maxCandidates: intInRange(input.maxCandidates, DEFAULTS.maxCandidates, 2, 5),
  }
}

function candidateSkill(candidate) {
  return isObject(candidate?.skill) ? candidate.skill : candidate
}

export function buildSystemOneRequest(prompt, candidates, cfg) {
  const config = normalizeSystemOne(cfg)
  const criteria = {}
  const list = Array.isArray(candidates) ? candidates.slice(0, config.maxCandidates) : []
  for (const candidate of list) {
    const skill = candidateSkill(candidate)
    if (!isObject(skill)) continue
    const rawId = skill.id === undefined || skill.id === null ? "" : String(skill.id).trim()
    if (!rawId) continue
    const id = rawId.slice(0, MAX_ID_CHARS)
    if (id === "none" || Object.prototype.hasOwnProperty.call(criteria, id)) continue
    const name = String(skill.name ?? id).slice(0, MAX_ID_CHARS)
    const description = String(skill.description ?? "").slice(0, MAX_DESCRIPTION_CHARS)
    criteria[id] = `${name}: ${description}`
  }
  criteria.none = NONE_CRITERION
  return {
    model: config.model,
    state: String(prompt ?? "").slice(0, MAX_PROMPT_CHARS),
    questions: {
      skill: {
        type: "choice",
        instructions: SKILL_INSTRUCTIONS,
        criteria,
      },
    },
  }
}

function allowedChoices(allowed) {
  if (allowed instanceof Set) return allowed
  if (Array.isArray(allowed)) return new Set(allowed)
  if (isObject(allowed)) {
    if (isObject(allowed.questions?.skill?.criteria)) {
      return new Set(Object.keys(allowed.questions.skill.criteria))
    }
    return new Set(Object.keys(allowed))
  }
  return null
}

export function parseSystemOneResponse(input, allowed) {
  let data = input
  if (typeof data === "string") {
    try {
      data = JSON.parse(data)
    } catch {
      return null
    }
  }
  if (!isPlainObject(data) || !isPlainObject(data.answers)) return null
  const answer = data.answers.skill
  if (!isPlainObject(answer) || answer.type !== "choice") return null
  if (typeof answer.choice !== "string" || answer.choice.length === 0) return null
  const choices = allowedChoices(allowed)
  if (choices && !choices.has(answer.choice)) return null
  if (!isPlainObject(answer.probabilities)) return null
  const values = Object.values(answer.probabilities)
  if (values.length === 0) return null
  let topProb = 0
  for (const value of values) {
    const prob = unitInterval(value)
    if (prob === null) return null
    if (prob > topProb) topProb = prob
  }
  return {
    choice: answer.choice,
    topProb,
    confidence: unitInterval(answer.confidence),
  }
}

function unavailable() {
  return {
    kind: "system-one",
    status: "unavailable",
    latency: 0,
    choice: null,
    topProb: null,
    confidence: null,
    provider: null,
    model: null,
  }
}

function readApiKey(env, name) {
  if (!isObject(env)) return ""
  const value = env[name]
  return typeof value === "string" ? value.trim() : ""
}

export async function runSystemOneShadow({
  prompt,
  candidates = [],
  config,
  fetchImpl = fetch,
  env = process.env,
} = {}) {
  const raw = isObject(config) && Object.prototype.hasOwnProperty.call(config, "systemOne")
    ? config.systemOne
    : config
  const cfg = normalizeSystemOne(raw)
  if (!cfg.enabled || !cfg.endpoint || !cfg.model ||
    (cfg.apiKeyEnv !== "" && !API_KEY_ENV.test(cfg.apiKeyEnv))) {
    return unavailable()
  }
  let apiKey = ""
  if (cfg.apiKeyEnv !== "") {
    apiKey = readApiKey(env, cfg.apiKeyEnv)
    if (!apiKey) return unavailable()
  }
  const provider = deriveProviderLabel(cfg.endpoint)
  const model = sanitizeModel(cfg.model)
  const request = buildSystemOneRequest(prompt, candidates, cfg)
  const headers = { "Content-Type": "application/json" }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const started = performance.now()
  const elapsed = () => {
    const value = performance.now() - started
    return Number.isFinite(value) && value >= 0 ? value : 0
  }
  const failed = () => ({
    kind: "system-one",
    status: "failed",
    latency: elapsed(),
    choice: null,
    topProb: null,
    confidence: null,
    provider,
    model,
  })

  const controller = new AbortController()
  let timer = null
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error("timeout"))
      }, cfg.timeoutMs)
    })
    const perform = async () => {
      const response = await fetchImpl(cfg.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(request),
        signal: controller.signal,
        redirect: "error",
      })
      if (!response || response.ok !== true || typeof response.status !== "number" ||
        response.status < 200 || response.status >= 300) {
        throw new Error("http")
      }
      return response.json()
    }
    const data = await Promise.race([perform(), timeout])
    const parsed = parseSystemOneResponse(data, request.questions.skill.criteria)
    if (!parsed) return failed()
    const lowConfidence = parsed.confidence === null || parsed.confidence < MIN_SHADOW_CONFIDENCE
    const status = parsed.choice === "none" || lowConfidence ? "abstain" : "ok"
    return {
      kind: "system-one",
      status,
      latency: elapsed(),
      choice: parsed.choice,
      topProb: parsed.topProb,
      confidence: parsed.confidence,
      provider,
      model,
    }
  } catch {
    return failed()
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

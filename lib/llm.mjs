// Optional OpenAI-compatible LLM tie-breaker for ambiguous lexical candidates.
// Local endpoints (localhost, 127.0.0.1, [::1]) may run without an API key; any other
// host requires the key env var named by llm.apiKeyEnv to be set.

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

// Trim trailing slashes without regex backtracking.
function trimTrailingSlashes(url) {
  const text = String(url)
  let end = text.length
  while (end > 0 && text[end - 1] === "/") end -= 1
  return text.slice(0, end)
}

export function isLocalHost(baseUrl) {
  try {
    return LOCAL_HOSTS.has(new URL(String(baseUrl)).hostname.toLowerCase())
  } catch {
    return false
  }
}

function buildUserPrompt(prompt, candidates) {
  const list = (candidates ?? [])
    .map(
      (candidate) =>
        `- id: ${candidate.skill.id}\n  name: ${candidate.skill.name}\n  description: ${String(candidate.skill.description ?? "").slice(0, 400)}`,
    )
    .join("\n")
  return `Request:\n${prompt}\n\nCandidate skills:\n${list}`
}

// Return a candidate, null for abstention, "unavailable" for missing configuration,
// or undefined for a retryable failure of an active resolver.
export async function llmRoute({
  prompt,
  candidates,
  llm,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  if (!llm?.enabled || !llm.baseUrl || !llm.model) return "unavailable"
  const apiKey = env?.[llm.apiKeyEnv] ?? ""
  if (!apiKey && !isLocalHost(llm.baseUrl)) return "unavailable"

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), llm.timeoutMs ?? 8000)
  try {
    const headers = { "content-type": "application/json" }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const res = await fetchImpl(`${trimTrailingSlashes(llm.baseUrl)}/chat/completions`, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: llm.model,
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              'You route a user request to at most one skill. Reply with only a JSON object: {"skill": "<id>"} or {"skill": null} when no skill clearly applies.',
          },
          { role: "user", content: buildUserPrompt(prompt, candidates) },
        ],
      }),
    })
    if (!res.ok) return undefined
    const data = await res.json()
    const content = data?.choices?.[0]?.message?.content ?? ""
    const text = String(content)
    const start = text.indexOf("{")
    const end = text.lastIndexOf("}")
    if (start === -1 || end < start) return undefined
    const parsed = JSON.parse(text.slice(start, end + 1))
    if (parsed.skill === null) return null
    return (
      (candidates ?? []).find(
        (candidate) => candidate.skill.id === parsed.skill || candidate.skill.name === parsed.skill,
      ) ?? undefined
    )
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

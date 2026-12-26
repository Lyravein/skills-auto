// Hardened lexical scorer: tokenizing, canonical-stem TF-IDF index, scoring
// with word-boundary phrase bonuses and a minimum matched unit count, exact
// match, and chitchat detection.

const STOPWORDS = new Set([
  // English function words and skill-description boilerplate
  "a", "about", "above", "after", "again", "against", "all", "also", "am", "an", "and", "any", "are", "as", "at",
  "be", "because", "been", "before", "being", "below", "between", "both", "but", "by", "can", "could", "did", "do",
  "does", "doing", "down", "during", "each", "few", "for", "from", "further", "had", "has", "have", "having", "he",
  "her", "here", "hers", "herself", "him", "himself", "his", "how", "i", "if", "in", "into", "is", "it", "its",
  "itself", "just", "me", "more", "most", "my", "myself", "no", "nor", "not", "now", "of", "off", "on", "once",
  "only", "or", "other", "our", "ours", "ourselves", "out", "over", "own", "same", "she", "should", "so", "some",
  "such", "than", "that", "the", "their", "theirs", "them", "themselves", "then", "there", "these", "they", "this",
  "those", "through", "to", "too", "under", "until", "up", "very", "was", "we", "were", "what", "when", "where",
  "which", "while", "who", "whom", "why", "will", "with", "would", "you", "your", "yours", "yourself", "yourselves",
  // Skill metadata boilerplate
  "agent", "ask", "asks", "should", "skill", "skills", "task", "tasks", "use", "used", "user", "users", "using",
  "want", "wants", "need", "needs", "help", "helps", "please", "e.g", "etc", "via", "per", "including", "include",
  // Indonesian function words
  "ada", "adalah", "agar", "aja", "akan", "aku", "anda", "apa", "atau", "bagi", "bahwa", "beberapa", "begitu", "belum",
  "bisa", "biar", "boleh", "dalam", "dan", "dari", "deh", "dengan", "di", "dia", "dong", "ga", "gaa", "gak", "hanya",
  "harus", "ini", "itu", "jadi", "jangan", "juga", "kah", "kami", "kamu", "kan", "ke", "kita", "kok", "lagi", "lah",
  "masih", "mau", "mereka", "nggak", "nya", "oleh", "pada", "pakai", "para", "pun", "punya", "saat", "saja", "sama",
  "sampai", "sebagai", "secara", "sedang", "sekarang", "sudah", "supaya", "tapi", "telah", "tentang", "tersebut",
  "tidak", "tolong", "untuk", "ya", "yang",
])

// Ack, greeting, and filler words that should never reach the scorer.
export const CHITCHAT_WORDS = new Set([
  "ok", "oke", "okay", "thanks", "thx", "makasih", "trims", "lanjut", "halo",
  "hai", "hi", "hello", "iya", "sip", "siap", "done", "selesai", "gas",
  "mantap", "nice", "cool", "tunggu", "wait", "hmm", "test",
])

export function tokenize(text) {
  const out = []
  const lower = String(text ?? "").toLowerCase()
  const re = /[a-z0-9]+(?:[-'][a-z0-9]+)*/g
  let m
  while ((m = re.exec(lower))) {
    const word = m[0]
    if (word.length < 2 || STOPWORDS.has(word)) continue
    out.push(word)
    if (word.includes("-")) {
      for (const part of word.split("-")) {
        if (part.length > 1 && !STOPWORDS.has(part)) out.push(part)
      }
    }
  }
  return out
}

export function stem(word) {
  if (word.length <= 3) return word
  if (word.endsWith("ies") && word.length > 4) return word.slice(0, -3) + "y"
  if (word.endsWith("ing") && word.length > 5) return word.slice(0, -3)
  if (word.endsWith("ed") && word.length > 4) return word.slice(0, -2)
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3) return word.slice(0, -1)
  return word
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// Whole-word phrase check. Hyphens and underscores count as word characters,
// so "bikin banner" does not match inside "bikin banners" or "re-bikin-bannerx".
function hasWholePhrase(haystack, phrase, { minLength = 3 } = {}) {
  const needle = String(phrase ?? "").toLowerCase().trim()
  if (needle.length < minLength) return false
  const re = new RegExp(`(^|[^a-z0-9_-])${escapeRegex(needle)}([^a-z0-9_-]|$)`)
  return re.test(haystack)
}

export function buildIndex(skills) {
  const docs = skills.map((skill) => {
    const weights = new Map()
    const add = (text, weight) => {
      for (const token of tokenize(text)) {
        const term = stem(token)
        weights.set(term, (weights.get(term) ?? 0) + weight)
      }
    }
    add(skill.name, 4)
    add(skill.description, 1)
    const triggers = skill.triggers ?? []
    if (triggers.length) add(triggers.join(" "), 3)
    return weights
  })

  const df = new Map()
  for (const weights of docs) {
    for (const term of weights.keys()) df.set(term, (df.get(term) ?? 0) + 1)
  }
  const n = Math.max(1, skills.length)
  const idf = new Map()
  for (const [term, count] of df) idf.set(term, Math.log(1 + n / count))

  return skills.map((skill, i) => ({ ...skill, weights: docs[i], idf }))
}

export function scoreSkills(prompt, index, { minLexicalMatches = 2 } = {}) {
  const counts = new Map()
  for (const token of tokenize(prompt)) {
    const term = stem(token)
    counts.set(term, (counts.get(term) ?? 0) + 1)
  }
  const lowerPrompt = String(prompt ?? "").toLowerCase()

  const scored = index.map((entry) => {
    let score = 0
    const matched = []
    for (const [term, qtf] of counts) {
      const wtf = entry.weights.get(term)
      if (!wtf) continue
      score += (entry.idf?.get(term) ?? 0) * Math.min(qtf, 2) * Math.log1p(wtf)
      matched.push(term)
    }

    // Numbers can qualify a matching product or version, never anchor a match.
    if (!matched.some((term) => /[a-z]/.test(term))) return { skill: entry, score: 0, matched: [] }
    let units = matched.length
    const namePhrase = String(entry.name ?? "").toLowerCase().replace(/[-_]+/g, " ").trim()
    // Single-word names stay governed by term matching, consistent with exactMatch.
    if (!isSingleWord(namePhrase) && hasWholePhrase(lowerPrompt, namePhrase)) {
      score += 4
      units += 1
    }
    let triggerHits = 0
    for (const trigger of entry.triggers ?? []) {
      if (hasWholePhrase(lowerPrompt, trigger)) triggerHits += 1
    }
    score += 2.5 * triggerHits
    units += triggerHits

    if (units < minLexicalMatches) score = 0
    return { skill: entry, score: Number(score.toFixed(3)), matched }
  })

  scored.sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id))
  return scored
}

// Single-word identifiers (no whitespace, hyphen, or underscore) are too
// ambiguous for plain mention matching, so they require a slash prefix.
function isSingleWord(value) {
  return !/[\s_-]/.test(value)
}

function hasSlashCommand(haystack, word) {
  if (!word) return false
  const re = new RegExp(`(^|[^a-z0-9_/-])/${escapeRegex(word)}([^a-z0-9_-]|$)`)
  return re.test(haystack)
}

// Layer 1 exact match: skill id, name, or declared trigger phrase appearing as
// a whole word sequence. Bypasses lexical thresholds and match-unit minimums.
// Single-word ids and names only match with an explicit slash prefix, and
// single-word triggers are left to Layer 2 lexical scoring.
export function exactMatch(skills, prompt) {
  const lower = String(prompt ?? "").toLowerCase()
  if (!lower.trim()) return null
  for (const skill of skills ?? []) {
    const id = String(skill.id ?? "").toLowerCase().trim()
    if (id) {
      const matched = isSingleWord(id)
        ? hasSlashCommand(lower, id)
        : hasWholePhrase(lower, id, { minLength: 1 })
      if (matched) return { skill, kind: "id" }
    }
    const name = String(skill.name ?? "").toLowerCase().trim()
    if (name && name !== id) {
      const matched = isSingleWord(name) ? hasSlashCommand(lower, name) : hasWholePhrase(lower, name)
      if (matched) return { skill, kind: "name" }
    }
    for (const trigger of skill.triggers ?? []) {
      const phrase = String(trigger ?? "").toLowerCase().trim()
      if (!phrase || isSingleWord(phrase)) continue
      if (hasWholePhrase(lower, phrase)) return { skill, kind: "trigger" }
    }
  }
  return null
}

export function isChitchat(prompt) {
  const tokens = tokenize(prompt)
  if (!tokens.length) return true
  return tokens.length <= 2 && tokens.every((token) => CHITCHAT_WORDS.has(token))
}

// Opt-in compact skill summary extraction. Never returns more than maxChars
// and never invents content: every source is taken from the skill itself.

const MIN_MAX_CHARS = 1
const MAX_MAX_CHARS = 9500
const DEFAULT_MAX_CHARS = 1200

function cleanText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim()
}

function clampMaxChars(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_CHARS
  const int = Math.trunc(value)
  if (int < MIN_MAX_CHARS) return MIN_MAX_CHARS
  if (int > MAX_MAX_CHARS) return MAX_MAX_CHARS
  return int
}

// Truncate on a sentence boundary when one exists near the cap, otherwise on a
// word boundary. Always appends "..." when text had to be cut.
function truncate(text, maxChars) {
  if (text.length <= maxChars) return text
  if (maxChars <= 3) return text.slice(0, maxChars)
  const budget = maxChars - 3
  const slice = text.slice(0, budget)
  const sentenceEnd = Math.max(
    slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "),
    slice.lastIndexOf("."), slice.lastIndexOf("!"), slice.lastIndexOf("?"),
  )
  let cut = slice
  if (sentenceEnd >= budget * 0.5) {
    cut = slice.slice(0, sentenceEnd + 1)
  } else {
    const space = slice.lastIndexOf(" ")
    if (space > 0) cut = slice.slice(0, space)
  }
  cut = cut.replace(/[\s.,;:!?-]+$/, "")
  if (!cut) cut = slice.trim()
  return `${cut}...`
}

// Walk lines outside fenced code blocks, yielding { type, text } records.
function scanBlocks(body) {
  const blocks = []
  const lines = String(body ?? "").split(/\r?\n/)
  let fence = null
  let paragraph = []
  const flush = () => {
    if (paragraph.length) {
      blocks.push({ type: "paragraph", text: cleanText(paragraph.join(" ")) })
      paragraph = []
    }
  }
  for (const raw of lines) {
    const line = raw.trim()
    const fenceMatch = /^(```+|~~~+)/.exec(line)
    if (fenceMatch) {
      flush()
      if (!fence) fence = fenceMatch[1][0]
      else if (fenceMatch[1][0] === fence) fence = null
      continue
    }
    if (fence) continue
    if (!line) {
      flush()
      continue
    }
    const heading = /^(#{1,2})\s+(.+?)\s*#*$/.exec(line)
    if (heading) {
      flush()
      blocks.push({ type: "heading", text: cleanText(heading[2]) })
      continue
    }
    if (/^#{3,}\s/.test(line)) continue
    paragraph.push(line)
  }
  flush()
  return blocks.filter((block) => block.text.length > 0)
}

export function extractSummary(skill, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  const cap = clampMaxChars(maxChars)
  const summary = cleanText(skill?.summary)
  if (summary) return { text: truncate(summary, cap), source: "frontmatter" }

  const description = cleanText(skill?.description)
  if (description) return { text: truncate(description, cap), source: "extracted" }

  const blocks = scanBlocks(skill?.body)
  const paragraph = blocks.find((block) => block.type === "paragraph")
  if (paragraph) return { text: truncate(paragraph.text, cap), source: "extracted" }

  const headings = blocks.filter((block) => block.type === "heading").map((block) => block.text)
  if (headings.length) {
    return { text: truncate(headings.join("; "), cap), source: "extracted" }
  }

  return { text: "", source: "none" }
}

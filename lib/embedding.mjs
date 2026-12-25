import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_MODEL = "qwen3-embedding:0.6b";
const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_KEEP_ALIVE = "30m";
const DEFAULT_HIGH_THRESHOLD = 0.62;
const DEFAULT_MEDIUM_THRESHOLD = 0.5;
const DEFAULT_MARGIN = 0.06;
const DEFAULT_MEDIUM_MARGIN = 0.03;
const BATCH_SIZE = 32;
const MIN_BATCH_TIMEOUT_MS = 15000;

// Trim trailing slashes without regex backtracking.
function trimTrailingSlashes(url) {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end -= 1;
  return url.slice(0, end);
}

function asText(value) {
  return value === undefined || value === null ? "" : String(value);
}

function numberOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function triggersOf(skill) {
  return Array.isArray(skill?.triggers) ? skill.triggers.map((trigger) => String(trigger)) : [];
}

function readEmbeddingConfig(embedding = {}) {
  const baseUrl = trimTrailingSlashes(asText(embedding?.baseUrl) || DEFAULT_BASE_URL);
  const model = asText(embedding?.model) || DEFAULT_MODEL;
  const hasTimeout = Number.isFinite(embedding?.timeoutMs) && embedding.timeoutMs > 0;
  const timeoutMs = hasTimeout ? embedding.timeoutMs : DEFAULT_TIMEOUT_MS;
  const hasKeepAlive = embedding?.keepAlive !== undefined && embedding?.keepAlive !== null;
  const keepAlive = hasKeepAlive ? embedding.keepAlive : DEFAULT_KEEP_ALIVE;
  return { baseUrl, model, timeoutMs, keepAlive };
}

function expandHome(dir, env) {
  if (dir === "~" || dir.startsWith("~/") || dir.startsWith("~\\")) {
    const home = env?.HOME || os.homedir();
    return dir === "~" ? home : path.join(home, dir.slice(2));
  }
  return dir;
}

export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  const score = dot / Math.sqrt(normA * normB);
  return Number.isFinite(score) ? score : 0;
}

export function classifySimilarity(ranked, embedding = {}) {
  const highThreshold = numberOr(embedding?.highThreshold, DEFAULT_HIGH_THRESHOLD);
  const mediumThreshold = numberOr(embedding?.mediumThreshold, DEFAULT_MEDIUM_THRESHOLD);
  const margin = numberOr(embedding?.margin, DEFAULT_MARGIN);
  const mediumMargin = numberOr(embedding?.mediumMargin, DEFAULT_MEDIUM_MARGIN);
  const list = Array.isArray(ranked) ? ranked : [];
  const top = list[0]?.score;
  if (!Number.isFinite(top)) return "none";
  const second = list[1]?.score;
  const hasSecond = Number.isFinite(second);

  if (top >= highThreshold) {
    // Strong, closely related skills (ui-styling vs shadcn-ui) stay a 2-line hint.
    if (!hasSecond || top - second >= margin) return "high";
    return "medium";
  }
  if (top >= mediumThreshold && (!hasSecond || top - second >= mediumMargin)) return "medium";
  return "none";
}

export function skillContentHash(skill) {
  const payload = `${asText(skill?.name)}\n${asText(skill?.description)}\n${triggersOf(skill).join("\n")}`;
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function skillVectorText(skill) {
  return `${asText(skill?.name)}\n${asText(skill?.description)}\n${triggersOf(skill).join(", ")}`;
}

export function vectorCachePath({ embedding = {}, env = process.env, host = "" } = {}) {
  const envDir = typeof env?.SKILLS_AUTO_CACHE_DIR === "string" ? env.SKILLS_AUTO_CACHE_DIR.trim() : "";
  const configDir = typeof embedding?.cacheDir === "string" ? embedding.cacheDir.trim() : "";
  let dir;
  if (envDir) dir = envDir;
  else if (configDir) dir = configDir;
  else dir = path.join(env?.HOME || os.homedir(), ".cache", "skills-auto");
  dir = expandHome(dir, env);
  const model = asText(embedding?.model) || DEFAULT_MODEL;
  const modelHash = crypto.createHash("sha256").update(model).digest("hex").slice(0, 16);
  const safeHost = host && host !== "default" && host !== "antigravity" ? String(host).toLowerCase().replace(/[^a-z0-9_-]/g, "") : "";
  return path.join(dir, `embeddings-${modelHash}${safeHost ? `-${safeHost}` : ""}.json`);
}
export function loadVectorCache(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const entries = data.entries && typeof data.entries === "object" && !Array.isArray(data.entries) ? data.entries : {};
    const dim = Number.isInteger(data.dim) && data.dim > 0 ? data.dim : 0;
    return { model: typeof data.model === "string" ? data.model : "", dim, entries };
  } catch {
    return null;
  }
}

export function saveVectorCache(file, { model, dim, entries } = {}) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const body = {
      model: asText(model) || DEFAULT_MODEL,
      dim: Number.isInteger(dim) && dim > 0 ? dim : 0,
      entries: entries && typeof entries === "object" && !Array.isArray(entries) ? entries : {},
    };
    const payload = JSON.stringify(body, null, 2);
    const tmpFile = `${file}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmpFile, payload, "utf8");
      fs.renameSync(tmpFile, file);
    } catch (err) {
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
      throw err;
    }
    return file;
  } catch {
    return null;
  }
}

function validateEmbeddings(data, expectedCount) {
  const embeddings = data && Array.isArray(data.embeddings) ? data.embeddings : null;
  if (!embeddings || embeddings.length !== expectedCount) {
    return { ok: false, reason: "bad-response" };
  }
  const vectors = [];
  let dim = 0;
  for (const vector of embeddings) {
    if (!Array.isArray(vector) || vector.length === 0) {
      return { ok: false, reason: "bad-response" };
    }
    if (!vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
      return { ok: false, reason: "bad-response" };
    }
    if (dim === 0) dim = vector.length;
    else if (vector.length !== dim) return { ok: false, reason: "dimension-mismatch" };
    vectors.push(vector);
  }
  return { ok: true, vectors };
}

export async function embedTexts({ texts, embedding = {}, fetchImpl = fetch } = {}) {
  const inputs = Array.isArray(texts) ? texts : [texts];
  if (inputs.length === 0) return { ok: true, vectors: [] };
  const { baseUrl, model, timeoutMs, keepAlive } = readEmbeddingConfig(embedding);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(`${baseUrl}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: inputs, keep_alive: keepAlive }),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted || err?.name === "AbortError") return { ok: false, reason: "timeout" };
      return { ok: false, reason: "network" };
    }
    if (!response.ok) {
      if (typeof response.text === "function") await response.text().catch(() => {});
      return { ok: false, reason: `http-${response.status}` };
    }
    let data;
    try {
      data = await response.json();
    } catch {
      if (controller.signal.aborted) return { ok: false, reason: "timeout" };
      return { ok: false, reason: "bad-response" };
    }
    return validateEmbeddings(data, inputs.length);
  } finally {
    clearTimeout(timer);
  }
}

export async function scoreEmbedding({
  prompt,
  skills = [],
  embedding = {},
  env = process.env,
  fetchImpl = fetch,
  host = "",
} = {}) {
  const promptResult = await embedTexts({ texts: [prompt], embedding, fetchImpl });
  if (!promptResult.ok) return { ok: false, reason: promptResult.reason };
  const promptVector = promptResult.vectors[0];
  const { model, timeoutMs } = readEmbeddingConfig(embedding);
  const cacheFile = vectorCachePath({ embedding, env, host });
  const cached = loadVectorCache(cacheFile);
  const cacheUsable = cached && cached.model === model && cached.dim > 0 ? cached : null;
  const cachedEntries = cacheUsable ? cacheUsable.entries : {};
  const skillHashes = skills.map((skill) => skillContentHash(skill));
  const entries = {};
  const missing = [];
  const missingHashes = [];
  for (let i = 0; i < skills.length; i += 1) {
    const hash = skillHashes[i];
    const entry = cachedEntries[hash];
    const vector = entry?.vector;
    const valid =
      cacheUsable &&
      Array.isArray(vector) &&
      vector.length === cacheUsable.dim &&
      vector.every((value) => typeof value === "number" && Number.isFinite(value));
    if (valid) {
      entries[hash] = { vector, updatedAt: Number.isFinite(entry?.updatedAt) ? entry.updatedAt : 0 };
    } else {
      missing.push(skills[i]);
      missingHashes.push(hash);
    }
  }

  if (skills.length === 0) {
    return { ok: true, ranked: [], confidence: "none", cacheFile };
  }
  if (missing.length > 0) {
    // Catalog batches get a longer cold-start budget; the prompt keeps exact timeoutMs.
    const configured = embedding?.batchTimeoutMs;
    const batchTimeoutMs = Number.isFinite(configured) ? configured : Math.max(timeoutMs, MIN_BATCH_TIMEOUT_MS);
    const batchEmbedding = { ...embedding, timeoutMs: batchTimeoutMs };
    let batchDim = 0;
    const updatedAt = Date.now();
    for (let start = 0; start < missing.length; start += BATCH_SIZE) {
      const chunk = missing.slice(start, start + BATCH_SIZE);
      const batch = await embedTexts({ texts: chunk.map(skillVectorText), embedding: batchEmbedding, fetchImpl });
      if (!batch.ok) return { ok: false, reason: batch.reason };
      const dim = batch.vectors[0].length;
      const badDim = (batchDim && dim !== batchDim) || (cacheUsable && dim !== cacheUsable.dim) || dim !== promptVector.length;
      if (badDim) return { ok: false, reason: "dimension-mismatch" };
      batchDim = dim;
      for (let i = 0; i < chunk.length; i += 1) {
        entries[missingHashes[start + i]] = { vector: batch.vectors[i], updatedAt };
      }
    }
    const toSave = {};
    for (const hash of skillHashes) toSave[hash] = entries[hash];
    saveVectorCache(cacheFile, { model, dim: batchDim, entries: toSave });
  } else if (promptVector.length !== cacheUsable.dim) {
    return { ok: false, reason: "dimension-mismatch" };
  }

  const ranked = skills
    .map((skill, index) => ({ skill, score: cosine(promptVector, entries[skillHashes[index]].vector) }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const idA = asText(a.skill?.id);
      const idB = asText(b.skill?.id);
      if (idA < idB) return -1;
      if (idA > idB) return 1;
      return 0;
    });

  return {
    ok: true,
    ranked,
    confidence: classifySimilarity(ranked, embedding),
    cacheFile,
  };
}

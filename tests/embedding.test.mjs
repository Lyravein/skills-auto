import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  cosine,
  classifySimilarity,
  skillContentHash,
  skillVectorText,
  vectorCachePath,
  loadVectorCache,
  saveVectorCache,
  embedTexts,
  scoreEmbedding,
} from "../lib/embedding.mjs";

const MODEL = "test-embed";

const EMBEDDING_DEFAULTS = {
  enabled: true,
  provider: "ollama",
  cacheDir: "",
  baseUrl: "http://127.0.0.1:11434",
  model: MODEL,
  highThreshold: 0.62,
  mediumThreshold: 0.5,
  margin: 0.06,
  mediumMargin: 0.03,
  keepAlive: "30m",
  timeoutMs: 2500,
  fallbackToLexical: true,
};

const TEST_SKILLS = [
  {
    id: "banner-design",
    name: "banner-design",
    description: "Design banners for social media and print",
    triggers: ["bikin banner"],
    body: "",
  },
  {
    id: "banner-copy",
    name: "banner-copy",
    description: "Write short promotional copy for social media ads",
    triggers: ["tulis caption"],
    body: "",
  },
];

function embeddingConfig(overrides = {}) {
  return { ...EMBEDDING_DEFAULTS, ...overrides };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-embed-"));
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup only.
  }
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    connection: "close",
  });
  res.end(payload);
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        let body = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          body = null;
        }
        requests.push({ method: req.method, url: req.url, body });
        try {
          handler(body, req, res);
        } catch {
          if (!res.headersSent) sendJson(res, 500, {});
          else res.end();
        }
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        url: `http://127.0.0.1:${address.port}`,
        requests,
      });
    });
  });
}

async function closeServer(server) {
  if (!server) return;
  if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  await new Promise((resolve) => server.close(() => resolve()));
}

function embedHandler(vectorFor) {
  return (body, req, res) => {
    const inputs = Array.isArray(body?.input) ? body.input : [body?.input];
    sendJson(res, 200, { model: body?.model, embeddings: inputs.map(vectorFor) });
  };
}

function skillVectorFor(text) {
  const value = String(text);
  if (value.startsWith("banner-design\n")) return [1, 0, 0, 0];
  if (value.startsWith("banner-copy\n")) return [0, 1, 0, 0];
  return [1, 0.2, 0, 0];
}

test("cosine, skillContentHash and skillVectorText follow the contract", () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([0, 0], [1, 0]), 0);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.ok(Number.isFinite(cosine([1, 2, 3], [3, 2, 1])));

  const skill = TEST_SKILLS[0];
  assert.equal(
    skillVectorText(skill),
    "banner-design\nDesign banners for social media and print\nbikin banner",
  );
  const expectedHash = sha256Hex(
    "banner-design\nDesign banners for social media and print\nbikin banner",
  ).slice(0, 16);
  assert.equal(skillContentHash(skill), expectedHash);
  assert.equal(skillContentHash(skill).length, 16);
});

test("classifySimilarity applies thresholds and margins", () => {
  const embedding = embeddingConfig();
  assert.equal(classifySimilarity([{ score: 0.7 }, { score: 0.55 }], embedding), "high");
  assert.equal(classifySimilarity([{ score: 0.62 }, { score: 0.58 }], embedding), "medium");
  assert.equal(classifySimilarity([{ score: 0.52 }, { score: 0.5 }], embedding), "none");
  assert.equal(classifySimilarity([{ score: 0.49 }], embedding), "none");
  assert.equal(classifySimilarity([{ score: 0.5 }], embedding), "medium");
  assert.equal(classifySimilarity([{ score: 0.7 }], embedding), "high");
  assert.equal(classifySimilarity([], embedding), "none");
});

test("classifySimilarity keeps a close high-score pair as medium", () => {
  const embedding = embeddingConfig();
  assert.equal(classifySimilarity([{ score: 0.701 }, { score: 0.695 }], embedding), "medium");
  assert.equal(classifySimilarity([{ score: 0.9 }, { score: 0.86 }], embedding), "medium");
  assert.equal(classifySimilarity([{ score: 0.701 }, { score: 0.6 }], embedding), "high");
  assert.equal(classifySimilarity([{ score: 0.52 }, { score: 0.5 }], embedding), "none");
});

test("scoreEmbedding chunks large catalogs into batches of 32 skills", async () => {
  const cacheDir = makeTempDir();
  let running = null;
  try {
    running = await startServer(embedHandler(() => [1, 0, 0, 0]));
    const skills = [];
    for (let i = 0; i < 40; i += 1) {
      skills.push({
        id: `skill-${i}`,
        name: `skill-${i}`,
        description: `Skill number ${i}`,
        triggers: [],
        body: "",
      });
    }
    const embedding = embeddingConfig({ cacheDir, baseUrl: running.url });
    const env = {};
    const result = await scoreEmbedding({ prompt: "pick a skill", skills, embedding, env });
    assert.equal(result.ok, true);
    assert.equal(result.ranked.length, 40);
    assert.equal(running.requests.length, 3);
    assert.equal(running.requests[0].body.input.length, 1);
    assert.equal(running.requests[1].body.input.length, 32);
    assert.equal(running.requests[2].body.input.length, 8);
    const cached = loadVectorCache(vectorCachePath({ embedding, env }));
    assert.ok(cached);
    assert.equal(Object.keys(cached.entries).length, 40);
  } finally {
    await closeServer(running?.server);
    removeDir(cacheDir);
  }
});

test("caches skill vectors on disk and reuses them", async () => {
  const cacheDir = makeTempDir();
  let running = null;
  try {
    running = await startServer(embedHandler(skillVectorFor));
    const embedding = embeddingConfig({ cacheDir, baseUrl: running.url });
    const env = {};

    const first = await scoreEmbedding({
      prompt: "bikin banner promosi",
      skills: TEST_SKILLS,
      embedding,
      env,
    });
    assert.equal(first.ok, true);
    assert.equal(first.confidence, "high");
    assert.equal(first.ranked.length, 2);
    assert.equal(first.ranked[0].skill.id, "banner-design");
    assert.equal(running.requests.length, 2);
    assert.equal(running.requests[0].url, "/api/embed");
    assert.equal(running.requests[0].body.model, MODEL);
    assert.equal(running.requests[0].body.keep_alive, "30m");
    assert.equal(running.requests[0].body.input.length, 1);
    assert.equal(running.requests[1].body.input.length, 2);

    const expectedPath = path.join(cacheDir, `embeddings-${sha256Hex(MODEL).slice(0, 16)}.json`);
    assert.equal(first.cacheFile, expectedPath);
    assert.equal(fs.existsSync(expectedPath), true);
    const cached = JSON.parse(fs.readFileSync(expectedPath, "utf8"));
    assert.equal(cached.model, MODEL);
    assert.equal(cached.dim, 4);
    assert.deepEqual(Object.keys(cached.entries).sort(), TEST_SKILLS.map(skillContentHash).sort());

    const second = await scoreEmbedding({
      prompt: "bikin banner promosi",
      skills: TEST_SKILLS,
      embedding,
      env,
    });
    assert.equal(second.ok, true);
    assert.equal(running.requests.length, 3);
    assert.equal(second.ranked[0].skill.id, "banner-design");
    assert.equal(second.ranked[0].score, first.ranked[0].score);
  } finally {
    await closeServer(running?.server);
    removeDir(cacheDir);
  }
});

test("writes cache atomically and drops unknown entries", async () => {
  const cacheDir = makeTempDir();
  let running = null;
  try {
    running = await startServer(embedHandler(skillVectorFor));
    const embedding = embeddingConfig({ cacheDir, baseUrl: running.url });
    const env = {};
    const cacheFile = vectorCachePath({ embedding, env });
    const staleHash = "deadbeefdeadbeef";
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        model: MODEL,
        dim: 4,
        entries: {
          [staleHash]: { vector: [0, 0, 0, 1], updatedAt: 1 },
        },
      }),
    );

    const result = await scoreEmbedding({
      prompt: "bikin banner promosi",
      skills: TEST_SKILLS,
      embedding,
      env,
    });
    assert.equal(result.ok, true);
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.deepEqual(Object.keys(cached.entries).sort(), TEST_SKILLS.map(skillContentHash).sort());
    assert.equal(Object.prototype.hasOwnProperty.call(cached.entries, staleHash), false);
    assert.deepEqual(fs.readdirSync(cacheDir), [path.basename(cacheFile)]);
  } finally {
    await closeServer(running?.server);
    removeDir(cacheDir);
  }
});

test("returns a dimension mismatch as failure", async () => {
  const cacheDir = makeTempDir();
  const prompt = "dimension mismatch prompt";
  let running = null;
  try {
    running = await startServer((body, req, res) => {
      const inputs = Array.isArray(body?.input) ? body.input : [body?.input];
      const embeddings = inputs.map((text) => (text === prompt ? [1, 0, 0] : [1, 0, 0, 0]));
      sendJson(res, 200, { embeddings });
    });
    const embedding = embeddingConfig({ cacheDir, baseUrl: running.url });
    const env = {};
    const result = await scoreEmbedding({ prompt, skills: TEST_SKILLS, embedding, env });
    assert.deepEqual(result, { ok: false, reason: "dimension-mismatch" });
    assert.equal(fs.existsSync(vectorCachePath({ embedding, env })), false);
  } finally {
    await closeServer(running?.server);
    removeDir(cacheDir);
  }
});

test("returns ok:false when Ollama is unreachable", async () => {
  const cacheDir = makeTempDir();
  let running = null;
  try {
    running = await startServer(embedHandler(skillVectorFor));
    const url = running.url;
    await closeServer(running.server);
    running = null;
    const embedding = embeddingConfig({ cacheDir, baseUrl: url, timeoutMs: 500 });
    const result = await scoreEmbedding({
      prompt: "bikin banner promosi",
      skills: TEST_SKILLS,
      embedding,
      env: {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "network");
  } finally {
    await closeServer(running?.server);
    removeDir(cacheDir);
  }
});

test("returns ok:false when the server exceeds timeoutMs", async () => {
  const cacheDir = makeTempDir();
  let running = null;
  try {
    running = await startServer(() => {
      // Accept the request and never reply.
    });
    const embedding = embeddingConfig({ cacheDir, baseUrl: running.url, timeoutMs: 150 });
    const started = Date.now();
    const result = await scoreEmbedding({
      prompt: "bikin banner promosi",
      skills: TEST_SKILLS,
      embedding,
      env: {},
    });
    const elapsed = Date.now() - started;
    assert.equal(result.ok, false);
    assert.equal(result.reason, "timeout");
    assert.ok(elapsed < 1500, `elapsed ${elapsed}ms`);
  } finally {
    await closeServer(running?.server);
    removeDir(cacheDir);
  }
});

test("invalid model response is rejected", async () => {
  const cacheDir = makeTempDir();
  const servers = [];
  try {
    const cases = [
      {
        name: "empty embeddings array",
        handler: (body, req, res) => sendJson(res, 200, { embeddings: [] }),
        reasons: ["bad-response"],
      },
      {
        name: "non-numeric vector",
        handler: (body, req, res) => sendJson(res, 200, { embeddings: [["a"]] }),
        reasons: ["bad-response"],
      },
      {
        name: "malformed json",
        handler: (body, req, res) => {
          res.writeHead(200, { "content-type": "application/json", connection: "close" });
          res.end("not json");
        },
        reasons: ["bad-response"],
      },
      {
        name: "http 500",
        handler: (body, req, res) => sendJson(res, 500, { error: "boom" }),
        reasons: ["http-500"],
      },
    ];
    for (const testCase of cases) {
      const running = await startServer(testCase.handler);
      servers.push(running.server);
      const embedding = embeddingConfig({ cacheDir, baseUrl: running.url });
      const result = await scoreEmbedding({
        prompt: "bikin banner promosi",
        skills: TEST_SKILLS,
        embedding,
        env: {},
      });
      assert.equal(result.ok, false, testCase.name);
      assert.ok(testCase.reasons.includes(result.reason), `${testCase.name}: ${result.reason}`);
    }
  } finally {
    for (const server of servers) await closeServer(server);
    removeDir(cacheDir);
  }
});

test("loadVectorCache and saveVectorCache round trip entries", () => {
  const cacheDir = makeTempDir();
  try {
    const file = path.join(cacheDir, "embeddings-test.json");
    assert.equal(loadVectorCache(file), null);
    const entries = { abc: { vector: [1, 0], updatedAt: 1 } };
    saveVectorCache(file, { model: MODEL, dim: 2, entries });
    const loaded = loadVectorCache(file);
    assert.equal(loaded.model, MODEL);
    assert.equal(loaded.dim, 2);
    assert.deepEqual(loaded.entries, entries);
    fs.writeFileSync(file, "{broken");
    assert.equal(loadVectorCache(file), null);
  } finally {
    removeDir(cacheDir);
  }
});

test("cache directory honors SKILLS_AUTO_CACHE_DIR", () => {
  const suffix = `embeddings-${sha256Hex(MODEL).slice(0, 16)}.json`;
  const withBoth = vectorCachePath({
    embedding: embeddingConfig({ cacheDir: "/tmp/cache-config" }),
    env: { SKILLS_AUTO_CACHE_DIR: "/tmp/cache-env" },
  });
  assert.equal(withBoth, path.join("/tmp/cache-env", suffix));

  const withConfigOnly = vectorCachePath({
    embedding: embeddingConfig({ cacheDir: "/tmp/cache-config" }),
    env: {},
  });
  assert.equal(withConfigOnly, path.join("/tmp/cache-config", suffix));

  const withHome = vectorCachePath({
    embedding: embeddingConfig({ cacheDir: "" }),
    env: { HOME: "/tmp/fake-home" },
  });
  assert.equal(withHome, path.join("/tmp/fake-home", ".cache", "skills-auto", suffix));
});

test("vectorCachePath suffixes a sanitized host except default and antigravity", () => {
  const hash = sha256Hex(MODEL).slice(0, 16);
  const embedding = embeddingConfig({ cacheDir: "/tmp/cache-config" });
  assert.equal(
    vectorCachePath({ embedding, env: {}, host: "opencode" }),
    path.join("/tmp/cache-config", `embeddings-${hash}-opencode.json`),
  );
  assert.equal(
    vectorCachePath({ embedding, env: {}, host: "Open Code/Weird!" }),
    path.join("/tmp/cache-config", `embeddings-${hash}-opencodeweird.json`),
  );
  for (const host of ["", "default", "antigravity"]) {
    assert.equal(
      vectorCachePath({ embedding, env: {}, host }),
      path.join("/tmp/cache-config", `embeddings-${hash}.json`),
    );
  }
});

test("embedTexts validates response shape and reports transport failures", async () => {
  const cacheDir = makeTempDir();
  let running = null;
  try {
    running = await startServer(embedHandler((text) => [1, 0, 0, 0]));
    const embedding = embeddingConfig({ cacheDir, baseUrl: running.url });
    const ok = await embedTexts({ texts: ["hello"], embedding });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.vectors, [[1, 0, 0, 0]]);
  } finally {
    await closeServer(running?.server);
    removeDir(cacheDir);
  }
});

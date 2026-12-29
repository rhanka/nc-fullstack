import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { LightweightMemoryStore } from "../src/services/lightweight-memory-store.ts";

function createStore(): LightweightMemoryStore {
  const root = mkdtempSync(path.join(os.tmpdir(), "nc-backend-ts-memory-"));
  return new LightweightMemoryStore(path.join(root, "memory.sqlite3"));
}

test("LightweightMemoryStore persists working memory", () => {
  const store = createStore();
  store.rememberWorkingMemory({
    sessionId: "session-a",
    role: "000",
    userMessage: "rewrite this draft",
    searchQuery: "ATA 56 windshield rivet",
    label: "demo",
    description: { observation: "demo" },
    responseText: "draft output",
    sources: { tech_docs: { sources: [{ doc: "a.md" }] } },
  });

  const memory = store.readWorkingMemory("session-a");
  assert.equal(memory.session_id, "session-a");
  assert.equal(memory.recent_history.length, 1);
});

function withMemoryEnv<T>(
  env: { readonly DATA_ROOT?: string; readonly LIGHTWEIGHT_MEMORY_DB_PATH?: string },
  run: () => T,
): T {
  const previous = {
    DATA_ROOT: process.env.DATA_ROOT,
    LIGHTWEIGHT_MEMORY_DB_PATH: process.env.LIGHTWEIGHT_MEMORY_DB_PATH,
  };
  try {
    if (env.DATA_ROOT === undefined) {
      delete process.env.DATA_ROOT;
    } else {
      process.env.DATA_ROOT = env.DATA_ROOT;
    }
    if (env.LIGHTWEIGHT_MEMORY_DB_PATH === undefined) {
      delete process.env.LIGHTWEIGHT_MEMORY_DB_PATH;
    } else {
      process.env.LIGHTWEIGHT_MEMORY_DB_PATH = env.LIGHTWEIGHT_MEMORY_DB_PATH;
    }
    return run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test("LightweightMemoryStore defaults to the memory path under DATA_ROOT", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nc-backend-ts-memory-root-"));
  withMemoryEnv({ DATA_ROOT: root }, () => {
    const store = new LightweightMemoryStore();
    assert.equal(store.dbPath, path.join(root, "memory", "lightweight_memory.sqlite3"));
    store.rememberWorkingMemory({
      sessionId: "session-rooted",
      role: "000",
      userMessage: "rooted memory",
      searchQuery: null,
      label: null,
      description: {},
      responseText: "draft",
      sources: {},
    });
    assert.equal(store.readWorkingMemory("session-rooted").recent_history.length, 1);
  });
});

test("LightweightMemoryStore honors LIGHTWEIGHT_MEMORY_DB_PATH over DATA_ROOT", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nc-backend-ts-memory-override-"));
  const customPath = path.join(root, "custom", "memory.sqlite3");
  withMemoryEnv({ DATA_ROOT: "/data/volume", LIGHTWEIGHT_MEMORY_DB_PATH: customPath }, () => {
    const store = new LightweightMemoryStore();
    assert.equal(store.dbPath, customPath);
  });
});

test("LightweightMemoryStore writes and searches episodic memory", () => {
  const store = createStore();
  const written = store.writeValidatedEpisode({
    episodeId: "episode-1",
    caseRef: "ATA-56-1",
    role: "100",
    label: "Rivet flushness",
    summary: "Right windshield rivet flushness corrected after review",
    corrections: ["updated wording"],
    sources: { tech_docs: { sources: [{ doc: "manual.md" }] } },
    validated: true,
  });

  assert.equal(written, true);
  const results = store.searchEpisodicMemory("right windshield rivet");
  assert.equal(results.length, 1);
  assert.equal(results[0]?.chunk_id, "episode-1");
});

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildMatchQuery,
  ensureLexicalIndexExists,
  hasLexicalSchema,
  rebuildLexicalIndex,
  searchLexicalCorpus,
  type LexicalCorpusConfig,
} from "../src/services/lexical-search.ts";

function createCorpus(): LexicalCorpusConfig {
  const root = mkdtempSync(path.join(os.tmpdir(), "nc-backend-ts-lexical-"));
  const sourceRoot = path.join(root, "source");
  mkdirSync(sourceRoot, { recursive: true });
  writeFileSync(
    path.join(sourceRoot, "ATA-56-demo.md"),
    "Right windshield rivet flushness out of tolerance.",
    "utf8",
  );
  writeFileSync(
    path.join(sourceRoot, "ATA-28-demo.md"),
    "Fuel tank grounding electrostatic discharge investigation.",
    "utf8",
  );
  return {
    name: "test",
    sourceRoot,
    fileGlobSuffix: ".md",
    dbPath: path.join(root, "fts.sqlite3"),
  };
}

test("buildMatchQuery tokenizes to prefix FTS terms", () => {
  assert.equal(buildMatchQuery("Right windshield rivet", "AND"), "right* AND windshield* AND rivet*");
});

test("searchLexicalCorpus rebuilds and returns ranked matches", () => {
  const corpus = createCorpus();
  const summary = rebuildLexicalIndex(corpus);
  assert.equal(summary.documentCount, 2);

  const results = searchLexicalCorpus(corpus, "windshield rivet", { limit: 5 });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.doc, "ATA-56-demo.md");
  assert.equal(results[0]?.lexical_rank, 1);
});

test("hasLexicalSchema is false without creating a missing database, true after a rebuild", () => {
  const corpus = createCorpus();
  assert.equal(hasLexicalSchema(corpus.dbPath), false);
  assert.equal(existsSync(corpus.dbPath), false);

  rebuildLexicalIndex(corpus);
  assert.equal(hasLexicalSchema(corpus.dbPath), true);
});

test("searchLexicalCorpus reads a populated index from a read-only database location", () => {
  const corpus = createCorpus();
  rebuildLexicalIndex(corpus);
  const dbDir = path.dirname(corpus.dbPath);
  try {
    chmodSync(corpus.dbPath, 0o444);
    chmodSync(dbDir, 0o555);

    const summary = ensureLexicalIndexExists(corpus);
    assert.equal(summary.documentCount, 2);
    assert.equal(summary.rebuilt, false);

    const results = searchLexicalCorpus(corpus, "windshield rivet", { limit: 5 });
    assert.equal(results.length, 1);
    assert.equal(results[0]?.doc, "ATA-56-demo.md");
  } finally {
    chmodSync(dbDir, 0o755);
    chmodSync(corpus.dbPath, 0o644);
  }
});

test("searchLexicalCorpus serves a populated index after the source root is removed", () => {
  const corpus = createCorpus();
  rebuildLexicalIndex(corpus);
  rmSync(corpus.sourceRoot, { recursive: true, force: true });

  const summary = ensureLexicalIndexExists(corpus);
  assert.equal(summary.documentCount, 2);
  assert.equal(summary.rebuilt, false);

  const results = searchLexicalCorpus(corpus, "windshield rivet", { limit: 5 });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.doc, "ATA-56-demo.md");
});

test("searchLexicalCorpus returns empty results when source root is absent and index is empty", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nc-backend-ts-lexical-missing-source-"));
  const corpus: LexicalCorpusConfig = {
    name: "missing_source",
    sourceRoot: path.join(root, "missing-source"),
    fileGlobSuffix: ".md",
    dbPath: path.join(root, "fts.sqlite3"),
  };

  const results = searchLexicalCorpus(corpus, "windshield rivet", { limit: 5 });

  assert.deepEqual(results, []);
});

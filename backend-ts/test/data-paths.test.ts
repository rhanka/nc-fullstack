import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import {
  getDefaultDataRoot,
  getNcDir,
  getTechDocsDir,
  resolveCorpusDir,
  resolveCorpusPath,
  resolveDataRoot,
  resolveLightweightMemoryDbPath,
} from "../src/data-paths.ts";
import { getNcVectorConfig, getTechDocsVectorConfig } from "../src/retrieval/vector-search.ts";
import { getDefaultFileDataConfig } from "../src/services/file-data-service.ts";
import { getEntitiesWikiConfig } from "../src/services/wiki-search.ts";

test("resolveDataRoot defaults to the repo api/data directory", () => {
  const root = resolveDataRoot({});
  assert.equal(root, getDefaultDataRoot());
  assert.ok(path.isAbsolute(root));
  assert.ok(root.endsWith(path.join("api", "data")));
  assert.equal(getTechDocsDir({}), path.join(root, "a220-tech-docs"));
  assert.equal(getNcDir({}), path.join(root, "a220-non-conformities"));
});

test("resolveDataRoot uses an absolute DATA_ROOT as is", () => {
  const env = { DATA_ROOT: "/data/volume" };
  assert.equal(resolveDataRoot(env), "/data/volume");
  assert.equal(getTechDocsDir(env), "/data/volume/a220-tech-docs");
  assert.equal(getNcDir(env), "/data/volume/a220-non-conformities");
  assert.equal(
    resolveCorpusPath(env, "tech_docs", "wiki", "index.json"),
    "/data/volume/a220-tech-docs/wiki/index.json",
  );
});

test("an absolute TECH_DOCS_DIR is used as is, not joined under the data root", () => {
  const env = { TECH_DOCS_DIR: "/home/someone/custom-docs" };
  const dir = getTechDocsDir(env);
  assert.equal(dir, "/home/someone/custom-docs");
  assert.equal(dir.includes(path.join("api", "data")), false);
  assert.equal(resolveCorpusDir(env, "tech_docs"), "/home/someone/custom-docs");
});

test("an absolute NC_DIR is used as is, not joined under the data root", () => {
  const env = { NC_DIR: "/srv/corpora/custom-nc" };
  const dir = getNcDir(env);
  assert.equal(dir, "/srv/corpora/custom-nc");
  assert.equal(dir.includes(path.join("api", "data")), false);
});

test("an absolute corpus dir wins over DATA_ROOT", () => {
  const env = { DATA_ROOT: "/data/volume", TECH_DOCS_DIR: "/elsewhere/docs" };
  assert.equal(getTechDocsDir(env), "/elsewhere/docs");
  assert.equal(getNcDir(env), "/data/volume/a220-non-conformities");
});

test("a relative corpus dir name is joined under DATA_ROOT or the default root", () => {
  assert.equal(
    getNcDir({ DATA_ROOT: "/data/volume", NC_DIR: "custom-nc" }),
    "/data/volume/custom-nc",
  );
  assert.equal(
    getNcDir({ NC_DIR: "custom-nc" }),
    path.join(getDefaultDataRoot(), "custom-nc"),
  );
  assert.equal(
    getTechDocsDir({ TECH_DOCS_DIR: "  custom-docs  " }),
    path.join(getDefaultDataRoot(), "custom-docs"),
  );
});

test("runtime configs honor absolute corpus dirs and DATA_ROOT", () => {
  const absoluteEnv = { TECH_DOCS_DIR: "/home/someone/custom-docs", NC_DIR: "/srv/corpora/custom-nc" };
  assert.equal(
    getTechDocsVectorConfig(absoluteEnv).manifestPath,
    "/home/someone/custom-docs/vector-export/manifest.json",
  );
  assert.equal(
    getNcVectorConfig(absoluteEnv).manifestPath,
    "/srv/corpora/custom-nc/vector-export/manifest.json",
  );
  assert.equal(
    getEntitiesWikiConfig(absoluteEnv).indexPath,
    "/home/someone/custom-docs/wiki/index.json",
  );

  const rootedEnv = { DATA_ROOT: "/data/volume" };
  assert.equal(
    getTechDocsVectorConfig(rootedEnv).manifestPath,
    "/data/volume/a220-tech-docs/vector-export/manifest.json",
  );
});

test("getDefaultFileDataConfig honors an absolute NC_DIR from the environment", () => {
  const previous = {
    DATA_ROOT: process.env.DATA_ROOT,
    TECH_DOCS_DIR: process.env.TECH_DOCS_DIR,
    NC_DIR: process.env.NC_DIR,
  };
  try {
    delete process.env.DATA_ROOT;
    delete process.env.TECH_DOCS_DIR;
    process.env.NC_DIR = "/srv/corpora/custom-nc";

    const config = getDefaultFileDataConfig();
    assert.equal(config.ncJsonDir, "/srv/corpora/custom-nc/json");
    assert.equal(config.ncJsonDir.includes(path.join("api", "data")), false);
    assert.ok(config.techDocsPagesDir.endsWith(path.join("a220-tech-docs", "pages")));

    process.env.DATA_ROOT = "/data/volume";
    delete process.env.NC_DIR;
    const rooted = getDefaultFileDataConfig();
    assert.equal(rooted.ncJsonDir, "/data/volume/a220-non-conformities/json");
    assert.equal(rooted.techDocsPagesDir, "/data/volume/a220-tech-docs/pages");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

test("resolveLightweightMemoryDbPath defaults under the resolved data root", () => {
  assert.equal(
    resolveLightweightMemoryDbPath({}),
    path.join(getDefaultDataRoot(), "memory", "lightweight_memory.sqlite3"),
  );
  assert.equal(
    resolveLightweightMemoryDbPath({ DATA_ROOT: "/data/volume" }),
    "/data/volume/memory/lightweight_memory.sqlite3",
  );
});

test("resolveLightweightMemoryDbPath honors an explicit override over DATA_ROOT", () => {
  assert.equal(
    resolveLightweightMemoryDbPath({
      DATA_ROOT: "/data/volume",
      LIGHTWEIGHT_MEMORY_DB_PATH: "/tmp/nc-memory/custom.sqlite3",
    }),
    "/tmp/nc-memory/custom.sqlite3",
  );

  const repoRoot = path.resolve(getDefaultDataRoot(), "..", "..");
  assert.equal(
    resolveLightweightMemoryDbPath({ LIGHTWEIGHT_MEMORY_DB_PATH: "tmp/memory.sqlite3" }),
    path.join(repoRoot, "tmp", "memory.sqlite3"),
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  buildPublishManifest,
  normalizeS3Prefix,
  requiredRuntimeEntries,
  resolveCorpusName,
} from "../scripts/publish_runtime_data.ts";

const TECH_DIR = "docs";
const NC_DIR = "nc";

async function writeFixtureFile(root: string, relativePath: string, content: string): Promise<void> {
  const absolutePath = path.join(root, relativePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, content, "utf8");
}

async function createSourceRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "nc-publish-fixture-"));
  for (const relativePath of requiredRuntimeEntries(TECH_DIR, NC_DIR)) {
    if (relativePath.endsWith("knowledge-manifest.json")) {
      await writeFixtureFile(root, relativePath, `{"corpus":"${relativePath}"}`);
    } else {
      await writeFixtureFile(root, `${relativePath}/sample.txt`, `content of ${relativePath}`);
    }
  }
  await writeFixtureFile(root, `${TECH_DIR}/wiki/parts/page.md`, "# Page\n\nBody.");
  await writeFixtureFile(root, `${NC_DIR}/json/record.json`, '{"id":"record-1"}');
  return root;
}

test("requiredRuntimeEntries lists the former baked-in runtime entries", () => {
  assert.deepEqual([...requiredRuntimeEntries("docs", "nc")], [
    "docs/lexical",
    "docs/ontology",
    "docs/pages",
    "docs/vector-export",
    "docs/wiki",
    "docs/knowledge-manifest.json",
    "nc/json",
    "nc/lexical",
    "nc/ontology",
    "nc/vector-export",
    "nc/wiki",
    "nc/knowledge-manifest.json",
  ]);
});

test("buildPublishManifest hashes every runtime file with sorted posix paths", async () => {
  const root = await createSourceRoot();
  const manifest = await buildPublishManifest(root, TECH_DIR, NC_DIR, "2026-01-01T00:00:00.000Z");

  assert.equal(manifest.version, 1);
  assert.equal(manifest.generatedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(manifest.techDocsDir, TECH_DIR);
  assert.equal(manifest.ncDir, NC_DIR);
  assert.equal(manifest.sourceFileCount, manifest.entries.length);
  assert.ok(manifest.sourceFileCount >= 14);
  assert.equal(
    manifest.sourceBytes,
    manifest.entries.reduce((sum, entry) => sum + entry.bytes, 0),
  );

  const paths = manifest.entries.map((entry) => entry.path);
  assert.deepEqual(paths, [...paths].sort((left, right) => left.localeCompare(right)));
  assert.ok(paths.every((entryPath) => !entryPath.includes("\\")));
  assert.ok(paths.includes("docs/wiki/parts/page.md"));
  assert.ok(paths.includes("nc/json/record.json"));

  const pageEntry = manifest.entries.find((entry) => entry.path === "docs/wiki/parts/page.md");
  assert.ok(pageEntry);
  const expectedSha256 = createHash("sha256").update("# Page\n\nBody.", "utf8").digest("hex");
  assert.equal(pageEntry!.sha256, expectedSha256);
  assert.equal(pageEntry!.bytes, Buffer.byteLength("# Page\n\nBody."));
});

test("buildPublishManifest fails when a required entry is missing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nc-publish-missing-"));
  await writeFixtureFile(root, "docs/wiki/index.json", "{}");
  await assert.rejects(
    buildPublishManifest(root, TECH_DIR, NC_DIR),
    /Missing required runtime entry/u,
  );
});

test("normalizeS3Prefix trims slashes and resolveCorpusName handles absolute values", () => {
  assert.equal(normalizeS3Prefix(undefined), "");
  assert.equal(normalizeS3Prefix(""), "");
  assert.equal(normalizeS3Prefix("/runtime/data/"), "runtime/data");
  assert.equal(normalizeS3Prefix("runtime"), "runtime");

  assert.equal(resolveCorpusName(undefined, "fallback-docs"), "fallback-docs");
  assert.equal(resolveCorpusName("custom-docs", "fallback-docs"), "custom-docs");
  assert.equal(resolveCorpusName("/srv/corpora/custom-docs", "fallback-docs"), "custom-docs");
});

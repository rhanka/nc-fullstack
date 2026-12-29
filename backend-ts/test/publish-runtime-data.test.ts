import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_NC_DIR_NAME, DEFAULT_TECH_DOCS_DIR_NAME } from "../src/data-paths.ts";
import {
  buildPublishManifest,
  buildS3ChildEnv,
  buildS5CmdArgs,
  normalizeS3Prefix,
  parsePublishOptions,
  requiredRuntimeEntries,
  resolveCorpusName,
  resolvePublishCorpusDir,
  runtimeEntryUploads,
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

const PUBLISHED_TECH_DIR = "published-docs";
const PUBLISHED_NC_DIR = "published-nc";

async function createAbsoluteCorpora(): Promise<{
  sourceRoot: string;
  techDir: string;
  ncDir: string;
}> {
  const corpusBase = await mkdtemp(path.join(os.tmpdir(), "nc-publish-absolute-corpora-"));
  const sourceRoot = await mkdtemp(path.join(os.tmpdir(), "nc-publish-absolute-root-"));
  for (const relativePath of requiredRuntimeEntries(PUBLISHED_TECH_DIR, PUBLISHED_NC_DIR)) {
    if (relativePath.endsWith("knowledge-manifest.json")) {
      await writeFixtureFile(corpusBase, relativePath, `{"corpus":"${relativePath}"}`);
    } else {
      await writeFixtureFile(corpusBase, `${relativePath}/sample.txt`, `content of ${relativePath}`);
    }
  }
  return {
    sourceRoot,
    techDir: path.join(corpusBase, PUBLISHED_TECH_DIR),
    ncDir: path.join(corpusBase, PUBLISHED_NC_DIR),
  };
}

test("resolvePublishCorpusDir resolves absolute, relative, and default corpus dirs", () => {
  const sourceRoot = "/srv/data-root";

  assert.deepEqual(resolvePublishCorpusDir(undefined, "fallback-docs", sourceRoot), {
    dir: path.join(sourceRoot, "fallback-docs"),
    name: "fallback-docs",
  });
  assert.deepEqual(resolvePublishCorpusDir("/srv/corpora/custom-docs", "fallback-docs", sourceRoot), {
    dir: "/srv/corpora/custom-docs",
    name: "custom-docs",
  });
  assert.deepEqual(resolvePublishCorpusDir("custom-docs", "fallback-docs", sourceRoot), {
    dir: path.join(sourceRoot, "custom-docs"),
    name: "custom-docs",
  });
  assert.deepEqual(resolvePublishCorpusDir("nested/custom-docs", "fallback-docs", sourceRoot), {
    dir: path.join(sourceRoot, "nested", "custom-docs"),
    name: "nested/custom-docs",
  });
  assert.throws(
    () => resolvePublishCorpusDir("../outside-docs", "fallback-docs", sourceRoot),
    /Invalid corpus directory name/u,
  );
  assert.throws(
    () => resolvePublishCorpusDir("/", "fallback-docs", sourceRoot),
    /Invalid absolute corpus directory/u,
  );
});

test("buildPublishManifest reads absolute corpus dirs outside the source root", async () => {
  const { sourceRoot, techDir, ncDir } = await createAbsoluteCorpora();

  const manifest = await buildPublishManifest(sourceRoot, techDir, ncDir);

  assert.equal(manifest.techDocsDir, PUBLISHED_TECH_DIR);
  assert.equal(manifest.ncDir, PUBLISHED_NC_DIR);
  const paths = manifest.entries.map((entry) => entry.path);
  assert.ok(paths.length > 0);
  assert.ok(paths.every((entryPath) => entryPath.startsWith(`${PUBLISHED_TECH_DIR}/`) || entryPath.startsWith(`${PUBLISHED_NC_DIR}/`)));
  assert.ok(paths.includes(`${PUBLISHED_TECH_DIR}/knowledge-manifest.json`));
  assert.ok(paths.includes(`${PUBLISHED_NC_DIR}/knowledge-manifest.json`));
});

test("runtimeEntryUploads maps absolute corpus dirs to published relative paths", async () => {
  const { techDir, ncDir } = await createAbsoluteCorpora();

  const uploads = runtimeEntryUploads(
    { dir: techDir, name: PUBLISHED_TECH_DIR },
    { dir: ncDir, name: PUBLISHED_NC_DIR },
  );

  assert.deepEqual(
    uploads.map((upload) => upload.relativePath),
    [...requiredRuntimeEntries(PUBLISHED_TECH_DIR, PUBLISHED_NC_DIR)],
  );
  assert.equal(uploads[0]?.absolutePath, path.join(techDir, "lexical"));
  assert.equal(
    uploads.at(-1)?.absolutePath,
    path.join(ncDir, "knowledge-manifest.json"),
  );
});

test("parsePublishOptions resolves absolute corpus dirs from the environment", async () => {
  const { sourceRoot, techDir, ncDir } = await createAbsoluteCorpora();

  const absolute = parsePublishOptions([], {
    DATA_ROOT: sourceRoot,
    TECH_DOCS_DIR: techDir,
    NC_DIR: ncDir,
  });
  assert.equal(absolute.sourceRoot, sourceRoot);
  assert.equal(absolute.techDocsDir, techDir);
  assert.equal(absolute.ncDir, ncDir);
  assert.equal(absolute.techDocsName, PUBLISHED_TECH_DIR);
  assert.equal(absolute.ncDirName, PUBLISHED_NC_DIR);

  const defaults = parsePublishOptions([], { DATA_ROOT: sourceRoot });
  assert.equal(defaults.techDocsDir, path.join(sourceRoot, DEFAULT_TECH_DOCS_DIR_NAME));
  assert.equal(defaults.ncDir, path.join(sourceRoot, DEFAULT_NC_DIR_NAME));
  assert.equal(defaults.techDocsName, DEFAULT_TECH_DOCS_DIR_NAME);
  assert.equal(defaults.ncDirName, DEFAULT_NC_DIR_NAME);
});

test("buildS3ChildEnv strips ambient AWS credentials and trims keys", () => {
  const childEnv = buildS3ChildEnv(
    {
      AWS_PROFILE: "ambient-profile",
      AWS_SHARED_CREDENTIALS_FILE: "/tmp/shared-credentials",
      AWS_SESSION_TOKEN: "ambient-session-token",
    },
    "  access-key  ",
    "  secret-key  ",
    "  eu-west-3  ",
  );

  assert.equal(childEnv.AWS_PROFILE, undefined);
  assert.equal(childEnv.AWS_SHARED_CREDENTIALS_FILE, undefined);
  assert.equal(childEnv.AWS_SESSION_TOKEN, undefined);
  assert.equal(childEnv.AWS_ACCESS_KEY_ID, "access-key");
  assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, "secret-key");
  assert.equal(childEnv.AWS_REGION, "eu-west-3");
});

test("buildS5CmdArgs prepends error-level logging", () => {
  assert.deepEqual(buildS5CmdArgs(["--endpoint-url", "https://example.invalid", "cp", "src", "dst"]), [
    "--log",
    "error",
    "--endpoint-url",
    "https://example.invalid",
    "cp",
    "src",
    "dst",
  ]);
});

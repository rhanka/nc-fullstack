import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { promisify } from "node:util";

import {
  DEFAULT_NC_DIR_NAME,
  DEFAULT_TECH_DOCS_DIR_NAME,
  resolveDataRoot,
  type DataPathEnv,
} from "../src/data-paths.ts";

const execFileAsync = promisify(execFile);

export interface PublishManifestEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface PublishManifest {
  readonly version: 1;
  readonly generatedAt: string;
  readonly techDocsDir: string;
  readonly ncDir: string;
  readonly sourceFileCount: number;
  readonly sourceBytes: number;
  readonly entries: readonly PublishManifestEntry[];
}

export interface PublishCorpusConfig {
  /** Absolute publisher-side corpus directory. */
  readonly dir: string;
  /** Corpus directory name published to S3 and recorded in the manifest. */
  readonly name: string;
}

export interface PublishOptions {
  readonly sourceRoot: string;
  /** Absolute publisher-side tech-docs corpus directory. */
  readonly techDocsDir: string;
  /** Absolute publisher-side non-conformities corpus directory. */
  readonly ncDir: string;
  /** Published tech-docs corpus name (manifest `techDocsDir`). */
  readonly techDocsName: string;
  /** Published non-conformities corpus name (manifest `ncDir`). */
  readonly ncDirName: string;
  readonly dryRun: boolean;
  readonly manifestOut: string | null;
}

type S3PublishEnv = Readonly<{
  S3_ENDPOINT?: string | undefined;
  S3_BUCKET?: string | undefined;
  S3_PREFIX?: string | undefined;
  S3_ACCESS_KEY?: string | undefined;
  S3_SECRET_KEY?: string | undefined;
  S3_REGION?: string | undefined;
}>;

const TECH_DOCS_SUBPATHS = [
  "lexical",
  "ontology",
  "pages",
  "vector-export",
  "wiki",
  "knowledge-manifest.json",
] as const;

const NC_SUBPATHS = [
  "json",
  "lexical",
  "ontology",
  "vector-export",
  "wiki",
  "knowledge-manifest.json",
] as const;

export function requiredRuntimeEntries(
  techDocsDir: string,
  ncDir: string,
): readonly string[] {
  return [
    ...TECH_DOCS_SUBPATHS.map((subpath) => `${techDocsDir}/${subpath}`),
    ...NC_SUBPATHS.map((subpath) => `${ncDir}/${subpath}`),
  ];
}

export interface RuntimeEntryUpload {
  readonly relativePath: string;
  readonly absolutePath: string;
}

export function runtimeEntryUploads(
  techDocs: PublishCorpusConfig,
  nc: PublishCorpusConfig,
): readonly RuntimeEntryUpload[] {
  const uploads: RuntimeEntryUpload[] = [];
  for (const subpath of TECH_DOCS_SUBPATHS) {
    uploads.push({
      relativePath: `${techDocs.name}/${subpath}`,
      absolutePath: path.join(techDocs.dir, subpath),
    });
  }
  for (const subpath of NC_SUBPATHS) {
    uploads.push({
      relativePath: `${nc.name}/${subpath}`,
      absolutePath: path.join(nc.dir, subpath),
    });
  }
  return uploads;
}

export function normalizeS3Prefix(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^\/+/u, "").replace(/\/+$/u, "");
}

export function resolveCorpusName(rawValue: string | undefined, fallback: string): string {
  const raw = rawValue?.trim() ?? "";
  if (!raw) {
    return fallback;
  }
  if (path.isAbsolute(raw)) {
    return path.basename(path.resolve(raw));
  }
  return raw;
}

export function resolvePublishCorpusDir(
  rawValue: string | undefined,
  fallback: string,
  sourceRoot: string,
): PublishCorpusConfig {
  const raw = rawValue?.trim() ?? "";
  if (!raw) {
    return { dir: path.join(sourceRoot, fallback), name: fallback };
  }
  if (path.isAbsolute(raw)) {
    const dir = path.resolve(raw);
    const name = path.basename(dir);
    if (!name || name === "." || name === ".." || name === path.sep) {
      throw new Error(`Invalid absolute corpus directory: ${raw}`);
    }
    return { dir, name };
  }
  const name = raw.split(path.sep).join("/").replace(/^\/+/u, "").replace(/\/+$/u, "");
  const segments = name.split("/");
  if (!name || segments.some((segment) => segment === ".." || segment === "")) {
    throw new Error(`Invalid corpus directory name: ${raw}`);
  }
  return { dir: path.resolve(sourceRoot, raw), name };
}

function toPublishCorpusConfig(
  value: string | PublishCorpusConfig,
  fallback: string,
  sourceRoot: string,
): PublishCorpusConfig {
  if (typeof value !== "string") {
    if (!value.dir?.trim() || !value.name?.trim()) {
      throw new Error("Invalid publish corpus configuration: dir and name are required");
    }
    return { dir: path.resolve(value.dir), name: value.name.trim() };
  }
  return resolvePublishCorpusDir(value, fallback, sourceRoot);
}

async function hashFile(filePath: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    stream.on("error", rejectPromise);
    stream.on("end", resolvePromise);
  });
  return { sha256: hash.digest("hex"), bytes };
}

async function collectEntryFiles(
  absolutePath: string,
  relativePath: string,
): Promise<readonly string[]> {
  const entryStat = await stat(absolutePath).catch(() => null);
  if (!entryStat) {
    throw new Error(`Missing required runtime entry: ${relativePath} (looked for ${absolutePath})`);
  }
  if (entryStat.isFile()) {
    return [absolutePath];
  }
  if (!entryStat.isDirectory()) {
    throw new Error(`Required runtime entry is neither a file nor a directory: ${relativePath}`);
  }

  const files: string[] = [];
  const pending: string[] = [absolutePath];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const dirents = await readdir(current, { withFileTypes: true });
    dirents.sort((left, right) => left.name.localeCompare(right.name));
    for (let index = dirents.length - 1; index >= 0; index -= 1) {
      const dirent = dirents[index]!;
      const childPath = path.join(current, dirent.name);
      if (dirent.isDirectory()) {
        pending.push(childPath);
      } else if (dirent.isFile()) {
        files.push(childPath);
      }
    }
  }
  if (files.length === 0) {
    throw new Error(`Required runtime directory is empty: ${relativePath}`);
  }
  files.sort((left, right) => left.localeCompare(right));
  return files;
}

export async function buildPublishManifest(
  sourceRoot: string,
  techDocsDir: string | PublishCorpusConfig,
  ncDir: string | PublishCorpusConfig,
  generatedAt: string = new Date().toISOString(),
): Promise<PublishManifest> {
  const techCorpus = toPublishCorpusConfig(techDocsDir, DEFAULT_TECH_DOCS_DIR_NAME, sourceRoot);
  const ncCorpus = toPublishCorpusConfig(ncDir, DEFAULT_NC_DIR_NAME, sourceRoot);
  const corpora: readonly {
    readonly config: PublishCorpusConfig;
    readonly subpaths: readonly string[];
  }[] = [
    { config: techCorpus, subpaths: TECH_DOCS_SUBPATHS },
    { config: ncCorpus, subpaths: NC_SUBPATHS },
  ];

  const entries: PublishManifestEntry[] = [];
  for (const { config, subpaths } of corpora) {
    for (const subpath of subpaths) {
      const relativePath = `${config.name}/${subpath}`;
      const files = await collectEntryFiles(path.join(config.dir, subpath), relativePath);
      for (const absoluteFile of files) {
        const manifestPath = `${config.name}/${path
          .relative(config.dir, absoluteFile)
          .split(path.sep)
          .join("/")}`;
        const { sha256, bytes } = await hashFile(absoluteFile);
        entries.push({ path: manifestPath, sha256, bytes });
      }
    }
  }
  entries.sort((left, right) => left.path.localeCompare(right.path));
  return {
    version: 1,
    generatedAt,
    techDocsDir: techCorpus.name,
    ncDir: ncCorpus.name,
    sourceFileCount: entries.length,
    sourceBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    entries,
  };
}

export function parsePublishOptions(
  args: readonly string[] = process.argv.slice(2),
  env: DataPathEnv & S3PublishEnv = process.env,
): PublishOptions {
  const { values } = parseArgs({
    args,
    options: {
      "source-root": { type: "string" },
      "tech-docs-dir": { type: "string" },
      "nc-dir": { type: "string" },
      "manifest-out": { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
    strict: true,
  });

  const sourceRoot = values["source-root"]
    ? path.resolve(values["source-root"])
    : resolveDataRoot(env);
  const techCorpus = resolvePublishCorpusDir(
    values["tech-docs-dir"]?.trim() || env.TECH_DOCS_DIR,
    DEFAULT_TECH_DOCS_DIR_NAME,
    sourceRoot,
  );
  const ncCorpus = resolvePublishCorpusDir(
    values["nc-dir"]?.trim() || env.NC_DIR,
    DEFAULT_NC_DIR_NAME,
    sourceRoot,
  );

  return {
    sourceRoot,
    techDocsDir: techCorpus.dir,
    ncDir: ncCorpus.dir,
    techDocsName: techCorpus.name,
    ncDirName: ncCorpus.name,
    dryRun: values["dry-run"] ?? false,
    manifestOut: values["manifest-out"] ? path.resolve(values["manifest-out"]) : null,
  };
}

function requireS3Env(env: S3PublishEnv): {
  endpoint: string;
  bucket: string;
  prefix: string;
  accessKey: string;
  secretKey: string;
} {
  const missing = (
    [
      ["S3_ENDPOINT", env.S3_ENDPOINT],
      ["S3_BUCKET", env.S3_BUCKET],
      ["S3_ACCESS_KEY", env.S3_ACCESS_KEY],
      ["S3_SECRET_KEY", env.S3_SECRET_KEY],
    ] as const
  )
    .filter(([, value]) => !value?.trim())
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
  return {
    endpoint: env.S3_ENDPOINT!.trim(),
    bucket: env.S3_BUCKET!.trim(),
    prefix: normalizeS3Prefix(env.S3_PREFIX),
    accessKey: env.S3_ACCESS_KEY!.trim(),
    secretKey: env.S3_SECRET_KEY!.trim(),
  };
}

export function buildS3ChildEnv(
  env: NodeJS.ProcessEnv,
  accessKey: string,
  secretKey: string,
  region?: string,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  delete childEnv.AWS_PROFILE;
  delete childEnv.AWS_SHARED_CREDENTIALS_FILE;
  delete childEnv.AWS_SESSION_TOKEN;
  childEnv.AWS_ACCESS_KEY_ID = accessKey.trim();
  childEnv.AWS_SECRET_ACCESS_KEY = secretKey.trim();
  const trimmedRegion = region?.trim();
  if (trimmedRegion) {
    childEnv.AWS_REGION = trimmedRegion;
  }
  return childEnv;
}

export function buildS5CmdArgs(args: readonly string[]): string[] {
  return ["--log", "error", ...args];
}

async function runS5Cmd(args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  try {
    await execFileAsync("s5cmd", buildS5CmdArgs(args), { env, maxBuffer: 10 * 1024 * 1024 });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim() ?? "";
    const code = (error as { code?: unknown }).code;
    const detail =
      code === "ENOENT"
        ? "s5cmd executable not found in PATH"
        : stderr
          ? stderr.slice(-2000)
          : error instanceof Error
            ? error.message
            : String(error);
    throw new Error(`s5cmd ${args[2] ?? "command"} failed: ${detail}`);
  }
}

function s3Destination(bucket: string, prefix: string, relativePath?: string): string {
  const base = prefix ? `s3://${bucket}/${prefix}` : `s3://${bucket}`;
  return relativePath ? `${base}/${relativePath}` : base;
}

export async function publishRuntimeData(
  options: PublishOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PublishManifest> {
  const manifest = await buildPublishManifest(
    options.sourceRoot,
    { dir: options.techDocsDir, name: options.techDocsName },
    { dir: options.ncDir, name: options.ncDirName },
  );
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;

  if (options.dryRun) {
    console.log(
      `[publish] dry-run source=${options.sourceRoot} files=${manifest.sourceFileCount} bytes=${manifest.sourceBytes}`,
    );
    if (options.manifestOut) {
      await mkdir(path.dirname(options.manifestOut), { recursive: true });
      await writeFile(options.manifestOut, manifestJson, "utf8");
      console.log(`[publish] dry-run manifest written to ${options.manifestOut}`);
    } else {
      process.stdout.write(manifestJson);
    }
    return manifest;
  }

  const { endpoint, bucket, prefix, accessKey, secretKey } = requireS3Env(env);
  const childEnv = buildS3ChildEnv(env, accessKey, secretKey, env.S3_REGION);

  const uploads = runtimeEntryUploads(
    { dir: options.techDocsDir, name: options.techDocsName },
    { dir: options.ncDir, name: options.ncDirName },
  );
  for (const { relativePath, absolutePath } of uploads) {
    const entryStat = await stat(absolutePath);
    if (entryStat.isDirectory()) {
      await runS5Cmd(
        ["--endpoint-url", endpoint, "cp", `${absolutePath}/*`, `${s3Destination(bucket, prefix, relativePath)}/`],
        childEnv,
      );
    } else {
      await runS5Cmd(
        ["--endpoint-url", endpoint, "cp", absolutePath, s3Destination(bucket, prefix, relativePath)],
        childEnv,
      );
    }
    console.log(`[publish] uploaded ${relativePath}`);
  }

  let tmpDir: string | null = null;
  try {
    let manifestPath = options.manifestOut;
    if (!manifestPath) {
      tmpDir = await mkdtemp(path.join(os.tmpdir(), "nc-publish-runtime-data-"));
      manifestPath = path.join(tmpDir, "manifest.json");
    }
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, manifestJson, "utf8");
    await runS5Cmd(
      ["--endpoint-url", endpoint, "cp", manifestPath, s3Destination(bucket, prefix, "manifest.json")],
      childEnv,
    );
  } finally {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  const manifestSha256 = createHash("sha256").update(manifestJson, "utf8").digest("hex");
  console.log(
    `[publish] done destination=${s3Destination(bucket, prefix)} files=${manifest.sourceFileCount} bytes=${manifest.sourceBytes} manifest_sha256=${manifestSha256}`,
  );
  return manifest;
}

export async function main(
  args: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const options = parsePublishOptions(args, env);
  await publishRuntimeData(options, env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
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

export interface PublishOptions {
  readonly sourceRoot: string;
  readonly techDocsDir: string;
  readonly ncDir: string;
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

export function requiredRuntimeEntries(
  techDocsDir: string,
  ncDir: string,
): readonly string[] {
  return [
    `${techDocsDir}/lexical`,
    `${techDocsDir}/ontology`,
    `${techDocsDir}/pages`,
    `${techDocsDir}/vector-export`,
    `${techDocsDir}/wiki`,
    `${techDocsDir}/knowledge-manifest.json`,
    `${ncDir}/json`,
    `${ncDir}/lexical`,
    `${ncDir}/ontology`,
    `${ncDir}/vector-export`,
    `${ncDir}/wiki`,
    `${ncDir}/knowledge-manifest.json`,
  ];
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
  sourceRoot: string,
  relativePath: string,
): Promise<readonly string[]> {
  const absolutePath = path.join(sourceRoot, relativePath);
  const entryStat = await stat(absolutePath).catch(() => null);
  if (!entryStat) {
    throw new Error(`Missing required runtime entry: ${relativePath} (under ${sourceRoot})`);
  }
  if (entryStat.isFile()) {
    return [relativePath];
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
        files.push(path.relative(sourceRoot, childPath).split(path.sep).join("/"));
      }
    }
  }
  if (files.length === 0) {
    throw new Error(`Required runtime directory is empty: ${relativePath}`);
  }
  return files;
}

export async function buildPublishManifest(
  sourceRoot: string,
  techDocsDir: string,
  ncDir: string,
  generatedAt: string = new Date().toISOString(),
): Promise<PublishManifest> {
  const entries: PublishManifestEntry[] = [];
  for (const relativePath of requiredRuntimeEntries(techDocsDir, ncDir)) {
    const files = await collectEntryFiles(sourceRoot, relativePath);
    for (const file of files) {
      const { sha256, bytes } = await hashFile(path.join(sourceRoot, file));
      entries.push({ path: file, sha256, bytes });
    }
  }
  entries.sort((left, right) => left.path.localeCompare(right.path));
  return {
    version: 1,
    generatedAt,
    techDocsDir,
    ncDir,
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

  return {
    sourceRoot: values["source-root"]
      ? path.resolve(values["source-root"])
      : resolveDataRoot(env),
    techDocsDir:
      values["tech-docs-dir"]?.trim() ||
      resolveCorpusName(env.TECH_DOCS_DIR, DEFAULT_TECH_DOCS_DIR_NAME),
    ncDir:
      values["nc-dir"]?.trim() || resolveCorpusName(env.NC_DIR, DEFAULT_NC_DIR_NAME),
    dryRun: values["dry-run"] ?? false,
    manifestOut: values["manifest-out"] ? path.resolve(values["manifest-out"]) : null,
  };
}

function requireS3Env(env: S3PublishEnv): {
  endpoint: string;
  bucket: string;
  prefix: string;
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
  childEnv.AWS_ACCESS_KEY_ID = accessKey;
  childEnv.AWS_SECRET_ACCESS_KEY = secretKey;
  const trimmedRegion = region?.trim();
  if (trimmedRegion) {
    childEnv.AWS_REGION = trimmedRegion;
  }
  return childEnv;
}

async function runS5Cmd(args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  try {
    await execFileAsync("s5cmd", [...args], { env, maxBuffer: 10 * 1024 * 1024 });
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
    options.techDocsDir,
    options.ncDir,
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

  const { endpoint, bucket, prefix } = requireS3Env(env);
  const childEnv = buildS3ChildEnv(
    env,
    env.S3_ACCESS_KEY!,
    env.S3_SECRET_KEY!,
    env.S3_REGION,
  );

  for (const relativePath of requiredRuntimeEntries(options.techDocsDir, options.ncDir)) {
    const absolutePath = path.join(options.sourceRoot, relativePath);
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

  let manifestPath = options.manifestOut;
  if (!manifestPath) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nc-publish-runtime-data-"));
    manifestPath = path.join(tmpDir, "manifest.json");
  }
  await mkdir(path.dirname(manifestPath), { recursive: true });
  await writeFile(manifestPath, manifestJson, "utf8");
  await runS5Cmd(
    ["--endpoint-url", endpoint, "cp", manifestPath, s3Destination(bucket, prefix, "manifest.json")],
    childEnv,
  );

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

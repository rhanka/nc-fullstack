import path from "node:path";
import { fileURLToPath } from "node:url";

export type DataPathEnv = Readonly<{
  DATA_ROOT?: string | undefined;
  TECH_DOCS_DIR?: string | undefined;
  NC_DIR?: string | undefined;
  LIGHTWEIGHT_MEMORY_DB_PATH?: string | undefined;
}>;

export type DataCorpusName = "tech_docs" | "non_conformities";

export const DEFAULT_TECH_DOCS_DIR_NAME = "a220-tech-docs";
export const DEFAULT_NC_DIR_NAME = "a220-non-conformities";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const DEFAULT_DATA_ROOT = path.join(REPO_ROOT, "api", "data");

function trimmed(value: string | undefined): string {
  return value?.trim() ?? "";
}

export function getDefaultDataRoot(): string {
  return DEFAULT_DATA_ROOT;
}

export function resolveDataRoot(env: DataPathEnv = process.env): string {
  const raw = trimmed(env.DATA_ROOT);
  if (!raw) {
    return DEFAULT_DATA_ROOT;
  }
  if (path.isAbsolute(raw)) {
    return path.resolve(raw);
  }
  return path.resolve(REPO_ROOT, raw);
}

export function resolveCorpusDir(env: DataPathEnv, corpus: DataCorpusName): string {
  const raw = trimmed(corpus === "tech_docs" ? env.TECH_DOCS_DIR : env.NC_DIR);
  if (raw && path.isAbsolute(raw)) {
    return path.resolve(raw);
  }
  const name =
    raw || (corpus === "tech_docs" ? DEFAULT_TECH_DOCS_DIR_NAME : DEFAULT_NC_DIR_NAME);
  return path.join(resolveDataRoot(env), name);
}

export function getTechDocsDir(env: DataPathEnv = process.env): string {
  return resolveCorpusDir(env, "tech_docs");
}

export function getNcDir(env: DataPathEnv = process.env): string {
  return resolveCorpusDir(env, "non_conformities");
}

export function resolveCorpusPath(
  env: DataPathEnv,
  corpus: DataCorpusName,
  ...segments: readonly string[]
): string {
  return path.join(resolveCorpusDir(env, corpus), ...segments);
}

export function resolveLightweightMemoryDbPath(env: DataPathEnv = process.env): string {
  const explicit = trimmed(env.LIGHTWEIGHT_MEMORY_DB_PATH);
  if (explicit) {
    return path.isAbsolute(explicit) ? path.resolve(explicit) : path.resolve(REPO_ROOT, explicit);
  }
  return path.join(resolveDataRoot(env), "memory", "lightweight_memory.sqlite3");
}

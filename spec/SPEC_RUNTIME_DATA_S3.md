# Runtime data on S3 — public API image without baked corpora

Status: accepted design (owner decision, 2026-12-28). Implementation in this
repository; Kubernetes manifests are owned by the Kubernetes team and are not
covered here beyond the contract in section 5.

## 1. Decision summary

The production API image (`backend-ts/Dockerfile`, final stage) is a public
image with no runtime corpus baked in. The runtime corpora (3.5 GB:
3,490,633,185 bytes in 29,562 files; first publication
`s3://nc-fullstack-data/v20261228/`) are published to an OVH S3 bucket. At pod
start, an init container running `s5cmd`
downloads the published prefix into a shared pod volume, verifies it against a
sha256 manifest, and only then does the Node API container start and read the
corpora from that volume.

Local development is unchanged: without `DATA_ROOT`, the API reads the corpora
from the repository-local data directory, exactly as before.

## 2. Image contents

Included in the production image:

- `backend-ts/` (Node/TypeScript API sources, scripts, `node_modules` from
  `npm ci`),
- `shared/`,
- `api/src/` (prompt files and the ATA codes JSON used for labels — code, not
  corpus data).

Not included:

- No file from the local runtime data directory, in any target. The `dev`
  target is unchanged and keeps receiving the corpora through bind mounts in
  `docker-compose.dev.yml`. The `.dockerignore` excludes the whole local data
  directory from the build context.

## 3. Bucket and volume layout

Publication uploads a single prefix. `S3_PREFIX` may be empty; below,
`<prefix>/` denotes `s3://$S3_BUCKET/$S3_PREFIX/` with the prefix omitted when
empty.

Each publication must use a fresh, never-reused prefix (for example
`runtime/<YYYY-MM-DD>-<short-git-sha>`): prefixes are immutable. The publish
script uploads with `s5cmd cp`, which never deletes objects, so re-publishing
to the same prefix would leave stale objects from superseded corpora in S3
and the init container would download them into `/data/`. A new prefix per
publication avoids any cleanup window that could delete data a running pod
is still reading. Retire old prefixes only after the rollout that supersedes
them has completed (bucket lifecycle expiry, or a manual delete of the old
prefix).

```text
<prefix>/
  manifest.json
  <tech-docs-dir>/
    lexical/  ontology/  pages/  vector-export/  wiki/
    knowledge-manifest.json
  <nc-dir>/
    json/  lexical/  ontology/  vector-export/  wiki/
    knowledge-manifest.json
```

`<tech-docs-dir>` and `<nc-dir>` are the corpus directory names used at
publication time. They are recorded in `manifest.json` (`techDocsDir`,
`ncDir`) and default to the existing local development names defined in
`backend-ts/src/data-paths.ts`. The init container copies the prefix contents
as-is, so the volume ends up with the same layout, plus `manifest.json` at the
volume root. The API does not read `manifest.json` at runtime; it exists for
completeness verification.

## 4. Environment variables

Names only — values are provided by the deployment, never committed.

Init container (download + verification):

| Variable | Purpose |
|---|---|
| `S3_ENDPOINT` | S3 endpoint URL of the OVH bucket |
| `S3_BUCKET` | Bucket name |
| `S3_PREFIX` | Prefix to download (may be empty) |
| `S3_ACCESS_KEY` | Read-only access key for the runtime |
| `S3_SECRET_KEY` | Read-only secret key for the runtime |
| `S3_REGION` | Optional. Region name; exported to `s5cmd` as `AWS_REGION` when set |

API container:

| Variable | Purpose |
|---|---|
| `DATA_ROOT` | Absolute path of the shared volume mount (proposed: `/data`) |
| `TECH_DOCS_DIR` | Optional. Relative name under `DATA_ROOT`, or absolute corpus path |
| `NC_DIR` | Optional. Relative name under `DATA_ROOT`, or absolute corpus path |
| `LIGHTWEIGHT_MEMORY_DB_PATH` | Optional. Writable SQLite path for working/episodic memory; defaults to `$DATA_ROOT/memory/lightweight_memory.sqlite3` (see 5.3) |

`S3_REGION` is accepted by both the init container and the publication
script when the endpoint requires an explicit region; each maps it to
`AWS_REGION` for `s5cmd` (the init container only needs it if the chosen
`s5cmd` build does).

Resolution rules for corpus paths (implemented in
`backend-ts/src/data-paths.ts`):

1. An absolute `TECH_DOCS_DIR` / `NC_DIR` is used as is. It is never joined
   under the data root.
2. Otherwise the corpus directory is `<DATA_ROOT>/<name>`, where `<name>` is
   the relative `TECH_DOCS_DIR` / `NC_DIR` value or the default name.
3. Without `DATA_ROOT`, `<DATA_ROOT>` is the repository-local data directory,
   so local development behavior is unchanged.
4. A relative `DATA_ROOT` resolves against the repository root; the
   Kubernetes deployment must use an absolute `DATA_ROOT`.
5. The lightweight memory database lives at `LIGHTWEIGHT_MEMORY_DB_PATH`
   when that variable is set (absolute, or relative to the repository
   root); otherwise it defaults to `$DATA_ROOT/memory/lightweight_memory.sqlite3`.
   It is the one runtime file the API writes (see 5.3).

## 5. Init-container contract

The Kubernetes team provides:

- A shared volume (for example `emptyDir`) mounted at the same path in the
  init container and in the API container. Proposed mount path: `/data`.
- The `S3_*` variables above in the init container, from a Kubernetes
  Secret (read-only credentials; see section 8).
- An init container image containing `s5cmd` and a way to run the manifest
  check (section 5.2).

### 5.1 Download

The init container copies the whole prefix into the volume root. The prefix
is normalized first (leading/trailing slashes stripped, omitted when empty)
so an empty `S3_PREFIX` never expands to `s3://$S3_BUCKET//*`, which matches
no objects:

```sh
PREFIX="${S3_PREFIX:-}"
while [ "${PREFIX#/}" != "$PREFIX" ]; do PREFIX="${PREFIX#/}"; done
while [ "${PREFIX%/}" != "$PREFIX" ]; do PREFIX="${PREFIX%/}"; done
export AWS_ACCESS_KEY_ID="$S3_ACCESS_KEY"
export AWS_SECRET_ACCESS_KEY="$S3_SECRET_KEY"
[ -n "${S3_REGION:-}" ] && export AWS_REGION="$S3_REGION"
s5cmd --endpoint-url "$S3_ENDPOINT" cp "s3://$S3_BUCKET/${PREFIX:+$PREFIX/}*" /data/
```

Credentials reach `s5cmd` through the standard AWS environment names
(`AWS_ACCESS_KEY_ID` from `S3_ACCESS_KEY`, `AWS_SECRET_ACCESS_KEY` from
`S3_SECRET_KEY`, `AWS_REGION` from `S3_REGION` when set). The wildcard must
stay quoted so `s5cmd` expands it.

### 5.2 Manifest verification (required before the API starts)

After the download, every entry of `/data/manifest.json` must exist under
`/data/` with a matching sha256 and byte size. Any mismatch or missing file
must fail the init container with a non-zero exit code, so the API container
never starts on incomplete data. Reference check (Node, no dependencies;
files are hashed by streaming, never loaded whole into memory):

```js
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => { bytes += chunk.length; hash.update(chunk); });
    stream.on('error', reject);
    stream.on('end', () => resolve({ sha256: hash.digest('hex'), bytes }));
  });
}

(async () => {
  const root = '/data';
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0 || manifest.entries.length !== manifest.sourceFileCount) {
    console.error('manifest entries are missing, empty, or inconsistent with sourceFileCount');
    process.exit(1);
  }
  for (const entry of manifest.entries) {
    const segments = typeof entry.path === 'string' ? entry.path.split('/') : [];
    if (!entry.path || path.isAbsolute(entry.path) || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      console.error(`manifest entry path is unsafe: ${entry.path}`);
      process.exit(1);
    }
    const filePath = path.resolve(root, entry.path);
    if (filePath !== root && !filePath.startsWith(root + path.sep)) {
      console.error(`manifest entry path escapes the data root: ${entry.path}`);
      process.exit(1);
    }
    const { sha256, bytes } = await sha256File(filePath); // throws when missing
    if (sha256 !== entry.sha256 || bytes !== entry.bytes) {
      console.error(`manifest mismatch: ${entry.path}`);
      process.exit(1);
    }
  }
  console.log(`manifest OK: ${manifest.entries.length} files`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
```

### 5.3 API container

The API container mounts the same volume at `/data` and is started with
`DATA_ROOT=/data` (plus `S3_*` variables absent — the API never talks to S3).
`TECH_DOCS_DIR` / `NC_DIR` overrides are not needed when the publication
names are the defaults; set them only when the publication used non-default
corpus names — either the published relative name under `DATA_ROOT` or an
absolute path inside the volume (section 4).

The `/data` mount may be `readOnly: true` on the API container. The
published lexical databases contain their schema, and the API opens existing
FTS databases read-only: retrieval creates and modifies no file under
`DATA_ROOT`, so the corpora volume can stay read-only (including under
`readOnlyRootFilesystem: true`).

The one writable runtime file is the lightweight memory database (working
and episodic memory). It defaults to
`$DATA_ROOT/memory/lightweight_memory.sqlite3`, which needs a writable
location. With a read-only `/data` mount, set `LIGHTWEIGHT_MEMORY_DB_PATH`
to a separate writable path — for example a dedicated `emptyDir` volume
mounted at `/tmp/nc-memory` with
`LIGHTWEIGHT_MEMORY_DB_PATH=/tmp/nc-memory/lightweight_memory.sqlite3`.
Without that override, the first memory write fails on a read-only mount.

## 6. Cold-start cost

In production, the k8s team uses a persistent 5 Gi PVC cache for the
shared volume: the init container syncs the immutable prefix with a
marker, so a cold start only re-downloads the full published corpora
(3.5 GB) when the prefix changes. Pod startup latency is therefore
dominated by this download and write only on a prefix change or a cold
cache; rollouts and scale-outs on an unchanged prefix reuse the cached
volume. A container restart inside an existing pod reuses the volume
and does not re-download. Size the volume and init-container resources
for the full corpora plus headroom (the production PVC cache is 5 Gi).

## 7. Publishing the corpora

From a checkout that contains up-to-date local corpora:

```sh
export S3_ENDPOINT=...   # OVH endpoint URL
export S3_BUCKET=...
export S3_PREFIX=...     # may be empty
export S3_ACCESS_KEY=... # publish (read/write) credentials
export S3_SECRET_KEY=...
export S3_REGION=...     # optional, when the endpoint requires a region

npm --prefix backend-ts run publish-runtime-data
```

The script (`backend-ts/scripts/publish_runtime_data.ts`) uploads exactly the
entries the image used to bake (section 3), then uploads `manifest.json`
last. The manifest contains, per file, the path relative to the data root,
its sha256, and its byte size, plus `techDocsDir`, `ncDir`, totals, and a
generation timestamp. `--dry-run` builds and prints/writes the manifest
without touching S3 and without requiring credentials. Publication requires a
read/write key; the runtime init container must use a separate read-only key.

The script maps the `S3_*` variables to the AWS names `s5cmd` expects
(`S3_ACCESS_KEY` → `AWS_ACCESS_KEY_ID`, `S3_SECRET_KEY` →
`AWS_SECRET_ACCESS_KEY`, `S3_REGION` → `AWS_REGION` when set) and strips any
ambient AWS profile or session token from the child environment, so only the
publish credentials are used. Corpora are read from `DATA_ROOT` (default:
the repository-local data directory); an absolute `TECH_DOCS_DIR` / `NC_DIR`
is read from that absolute directory and published under its basename.
Use a fresh `S3_PREFIX` for every publication (section 3): prefixes are
immutable, because `s5cmd cp` never deletes superseded objects.

## 8. Credentials: storage and rotation cycle

- Credential values live only in the local `.env` file (gitignored) for
  publication and in the Kubernetes Secret for the runtime. Repository files,
  tickets, and logs only ever mention variable names.
- Use two distinct key pairs on the OVH account: a read/write pair for
  publication (kept locally, never deployed) and a read-only pair for the
  init container (deployed as a Secret, never used to publish).
- Rotation cycle:
  1. Create the replacement key pair in the OVH console.
  2. Update `.env` (publication) and/or the Kubernetes Secret (runtime).
  3. Roll out the pods; the new init containers download with the new
     read-only key. Verify API health and retrieval summaries.
  4. Revoke the old key pair in the OVH console.
  5. Record the rotation (date, variable names, operator) in the ops log —
     never the values.
- Rotate at least quarterly, and immediately on personnel changes or any
  suspicion of disclosure. A revoked read-only key only forces a rollout; a
  revoked publication key only blocks the next publication.

## 9. Open points for the Kubernetes team

1. Confirm the shared mount path (`/data` proposed) and set `DATA_ROOT`
   accordingly in the API container.
2. Provide the real `S3_ENDPOINT`, `S3_BUCKET`, and `S3_PREFIX` values and
   create the bucket (it does not exist yet).
3. Create the read-only key pair for the init container and store it in a
   Kubernetes Secret under the names in section 4.
4. Pick the init container image: it must contain `s5cmd` and support the
   manifest check in section 5.2.
5. Size the shared volume and init-container CPU/memory/network allowance
   for a full 3.5 GB download when the prefix changes (persistent 5 Gi
   PVC cache, section 6).
6. Confirm whether the deployment needs `S3_REGION` in the init container.
7. Confirm the read-only `/data` mount on the API container and provide the
   separate writable volume for `LIGHTWEIGHT_MEMORY_DB_PATH` (section 5.3),
   plus the per-publication prefix naming scheme (section 3).

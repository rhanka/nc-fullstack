# Runtime data on S3 — public API image without baked corpora

Status: accepted design (owner decision, 2026-12-28). Implementation in this
repository; Kubernetes manifests are owned by the Kubernetes team and are not
covered here beyond the contract in section 5.

## 1. Decision summary

The production API image (`backend-ts/Dockerfile`, final stage) is a public
image with no runtime corpus baked in. The runtime corpora (about 1.1 GB) are
published to an OVH S3 bucket. At pod start, an init container running `s5cmd`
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

publication uploads a single prefix. `S3_PREFIX` may be empty; below,
`<prefix>/` denotes `s3://$S3_BUCKET/$S3_PREFIX/` with the prefix omitted when
empty.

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

API container:

| Variable | Purpose |
|---|---|
| `DATA_ROOT` | Absolute path of the shared volume mount (proposed: `/data`) |
| `TECH_DOCS_DIR` | Optional. Relative name under `DATA_ROOT`, or absolute corpus path |
| `NC_DIR` | Optional. Relative name under `DATA_ROOT`, or absolute corpus path |

`S3_REGION` is additionally accepted by the publication script when the
endpoint requires an explicit region; the init container only needs it if the
chosen `s5cmd` build does.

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

## 5. Init-container contract

The Kubernetes team provides:

- A shared volume (for example `emptyDir`) mounted at the same path in the
  init container and in the API container. Proposed mount path: `/data`.
- The five `S3_*` variables above in the init container, from a Kubernetes
  Secret (read-only credentials; see section 8).
- An init container image containing `s5cmd` and a way to run the manifest
  check (section 5.2).

### 5.1 Download

The init container copies the whole prefix into the volume root:

```sh
s5cmd --endpoint-url "$S3_ENDPOINT" cp "s3://$S3_BUCKET/$S3_PREFIX/*" /data/
```

Credentials reach `s5cmd` through the standard AWS environment names
(`AWS_ACCESS_KEY_ID` from `S3_ACCESS_KEY`, `AWS_SECRET_ACCESS_KEY` from
`S3_SECRET_KEY`). The wildcard must stay quoted so `s5cmd` expands it.

### 5.2 Manifest verification (required before the API starts)

After the download, every entry of `/data/manifest.json` must exist under
`/data/` with a matching sha256 and byte size. Any mismatch or missing file
must fail the init container with a non-zero exit code, so the API container
never starts on incomplete data. Reference check (Node, no dependencies):

```js
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = '/data';
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
for (const entry of manifest.entries) {
  const filePath = path.join(root, entry.path);
  const data = fs.readFileSync(filePath); // throws when missing
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  if (sha256 !== entry.sha256 || data.length !== entry.bytes) {
    console.error(`manifest mismatch: ${entry.path}`);
    process.exit(1);
  }
}
console.log(`manifest OK: ${manifest.entries.length} files`);
```

### 5.3 API container

The API container mounts the same volume at `/data` and is started with
`DATA_ROOT=/data` (plus `S3_*` variables absent — the API never talks to S3).
Absolute `TECH_DOCS_DIR` / `NC_DIR` overrides are not needed when the
publication names are the defaults; set them only to point at non-default
absolute corpus paths inside the volume.

## 6. Cold-start cost

Every new pod downloads the full published corpora once (about 1.1 GB) in its
init container and writes them to the shared volume. Pod startup latency is
therefore dominated by this download and write; rollouts and scale-outs pay
the cost per pod. A container restart inside an existing pod reuses the
volume and does not re-download. Size the volume and init-container resources
for the full corpora plus headroom (recommend at least 2 GiB of volume space).

## 7. Publishing the corpora

From a checkout that contains up-to-date local corpora:

```sh
export S3_ENDPOINT=...   # OVH endpoint URL
export S3_BUCKET=...
export S3_PREFIX=...     # may be empty
export S3_ACCESS_KEY=... # publish (read/write) credentials
export S3_SECRET_KEY=...

npm --prefix backend-ts run publish-runtime-data
```

The script (`backend-ts/scripts/publish_runtime_data.ts`) uploads exactly the
entries the image used to bake (section 3), then uploads `manifest.json`
last. The manifest contains, per file, the path relative to the data root,
its sha256, and its byte size, plus `techDocsDir`, `ncDir`, totals, and a
generation timestamp. `--dry-run` builds and prints/writes the manifest
without touching S3 and without requiring credentials. Publication requires a
read/write key; the runtime init container must use a separate read-only key.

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
   for a full 1.1 GB download per cold start (section 6).
6. Confirm whether the deployment needs `S3_REGION` in the init container.

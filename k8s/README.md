# Kubernetes contract

This repository does not ship Kubernetes manifests. The k8s team owns
everything that runs in the cluster, in the `k8s-ops` repository under
`tenants/nc-fullstack`:

- the Deployment (init container running `s5cmd`, `DATA_ROOT` env, shared
  `emptyDir` volume populated at pod start),
- the Service and the NetworkPolicy,
- the scale-to-zero setup (KEDA owns the replica count),
- the runtime Secret `nc-chatbot-api-secrets`.

Nothing from this repo is applied to the cluster. The CD workflow
(`.github/workflows/deploy-k8s.yml`) only publishes the data-free API
image and points the existing Deployment at it.

## Image

- Reference: `ghcr.io/rhanka/nc-fullstack-api`, published public on GHCR
  (no pull secret needed, no registry secret in the Deployment).
- Tag: immutable git SHA of the source commit.
- Digest: pushed digest recorded in the workflow job summary. Bump
  `k8s-ops` `main` to the same tag so `main` reflects production.

## Deploy and rollback

The workflow (master only) runs `kubectl set image` on the existing
Deployment with the `tag@digest` reference, waits for the rollout, then
smokes `GET /ping` on the public API URL (status `ok`, both corpora
`exportReady`). On rollout or smoke failure it sets the previous image
back. It never sets replicas and never touches any Secret.

## Runtime contract expected from k8s-ops

- `DATA_ROOT` set to the absolute mount path of the shared volume.
- Corpus directory names provided through the usual env vars, resolved
  relative to `DATA_ROOT` (or absolute when set that way).
- Runtime credentials delivered through `nc-chatbot-api-secrets`
  (owned and rotated by the k8s team); the init container maps them to
  the `AWS_*` names `s5cmd` expects.
- The corpora volume stays read-only for the API container; writable
  memory data goes to a separate writable path.

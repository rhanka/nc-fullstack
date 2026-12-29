# Kubernetes contract

This repository does not ship Kubernetes manifests. The k8s team owns
everything that runs in the cluster, in the `k8s-ops` repository under
`tenants/nc-fullstack`:

- the Deployment (init container running `s5cmd`, `DATA_ROOT` env, shared
  data volume populated at pod start; in production k8s-ops backs it
  with a data PVC cache, see below),
- the Service and the NetworkPolicy,
- the scale-to-zero setup (KEDA owns the replica count),
- the runtime Secret `nc-chatbot-api-secrets`.

Nothing from this repo is applied to the cluster. The CD workflow
(`.github/workflows/deploy-k8s.yml`) only publishes the data-free API
image and points the existing Deployment at it.

## Cluster contract names

- Namespace: `nc-fullstack`
- Deployment: `nc-chatbot-api`
- API container: `api`
- Runtime Secret (owned by k8s-ops): `nc-chatbot-api-secrets`
- GitHub secret consumed by the CD workflow:
  `K8S_CI_KUBECONFIG_B64` (base64 kubeconfig for the dedicated
  ServiceAccount `nc-ci-deployer`, limited to get/patch/watch on
  deployments and get/list/watch on replicasets and pods in
  namespace `nc-fullstack`; the workflow maps it to the
  `KUBECONFIG_B64` env alias and never echoes it)
- Rotation of `K8S_CI_KUBECONFIG_B64`: the k8s team rotates it
  every 90 days, and immediately on suspected leak, updating the
  GitHub secret with the new kubeconfig for `nc-ci-deployer`.
- Data volume: k8s-ops uses a data PVC cache for the corpora volume
  in production. The API container only sees the mount at
  `DATA_ROOT`; cache state and any re-download on cold start are
  owned by k8s-ops.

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

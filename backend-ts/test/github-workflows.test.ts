import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const deployK8sWorkflow = readFileSync(new URL("../../.github/workflows/deploy-k8s.yml", import.meta.url), "utf8");
const deployUiWorkflow = readFileSync(new URL("../../.github/workflows/deploy-ui.yml", import.meta.url), "utf8");
const prCiWorkflow = readFileSync(new URL("../../.github/workflows/pr-ci.yml", import.meta.url), "utf8");
const legacyDeployApiPath = new URL("../../.github/workflows/deploy-api.yml", import.meta.url);

function assertBefore(first: string, second: string, workflow: string) {
  const firstIndex = workflow.indexOf(first);
  const secondIndex = workflow.indexOf(second);
  assert.ok(firstIndex >= 0, `missing marker: ${first}`);
  assert.ok(secondIndex >= 0, `missing marker: ${second}`);
  assert.ok(firstIndex < secondIndex, `expected "${first}" before "${second}"`);
}

test("legacy serverless deploy workflow is removed", () => {
  assert.equal(existsSync(legacyDeployApiPath), false);
});

test("Kubernetes deploy workflow publishes the public GHCR image with an immutable SHA tag", () => {
  assert.match(deployK8sWorkflow, /^name: Deploy API to Kubernetes$/m);
  assert.match(deployK8sWorkflow, /IMAGE_NAME:\s+ghcr\.io\/rhanka\/nc-fullstack-api/);
  assert.match(deployK8sWorkflow, /image_tag=\$GITHUB_SHA/);
  assert.doesNotMatch(deployK8sWorkflow, /\$\{\{\s*github\.sha\s*\}\}/);
  assert.match(deployK8sWorkflow, /docker buildx build --load/);
  assert.doesNotMatch(deployK8sWorkflow, /docker buildx build[^\n]*--push/);
  assert.match(deployK8sWorkflow, /sha256:\[a-f0-9\]/);
  assert.ok(deployK8sWorkflow.includes("\\{64\\}"), "digest regex must require 64 hex chars");
  assert.doesNotMatch(deployK8sWorkflow, /sha256:\[a-f0-9\]\*/);
  assert.match(deployK8sWorkflow, /password:\s+\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/);
  assert.match(deployK8sWorkflow, /docker push "\$\{IMAGE_NAME\}:\$\{IMAGE_TAG\}"/);
  assert.match(deployK8sWorkflow, /echo "image_digest=\$digest" >> "\$GITHUB_OUTPUT"/);
  assert.match(deployK8sWorkflow, /"\$GITHUB_STEP_SUMMARY"/);
  assertBefore("Digest:", '"$GITHUB_STEP_SUMMARY"', deployK8sWorkflow);
  assert.doesNotMatch(deployK8sWorkflow, /secrets\.REGISTRY/);
  assert.doesNotMatch(deployK8sWorkflow, /action-scw/);
  assert.doesNotMatch(deployK8sWorkflow, /SCW_/);
});

test("Kubernetes deploy workflow proves the image holds no runtime data before pushing", () => {
  assert.match(deployK8sWorkflow, /- name: Verify image contains no runtime data/);
  assert.match(deployK8sWorkflow, /docker run --rm --entrypoint sh/);
  assert.doesNotMatch(deployK8sWorkflow, /find \/app/);
  assert.ok(deployK8sWorkflow.includes("find / \\("), "scan must start at the filesystem root");
  assert.ok(deployK8sWorkflow.includes("-prune"), "scan must prune /proc, /sys and /dev");
  assert.match(deployK8sWorkflow, /-path \/data /);
  assert.match(deployK8sWorkflow, /\/data\/\*/);
  assert.match(deployK8sWorkflow, /\/api\/data\*/);
  assert.match(deployK8sWorkflow, /a220-tech-docs\*/);
  assert.match(deployK8sWorkflow, /a220-non-conformities\*/);
  assert.match(deployK8sWorkflow, /knowledge-manifest\.json/);
  assert.match(deployK8sWorkflow, /vector-export\*/);
  assert.match(deployK8sWorkflow, /runtime-bundles\*/);
  assert.match(deployK8sWorkflow, /\*\.sqlite\*/);
  assert.match(deployK8sWorkflow, /\*\.tar\.zst/);
  assert.match(deployK8sWorkflow, /docker image inspect/);
  assert.ok(deployK8sWorkflow.includes("2147483648"), "image size must be bounded at 2 GiB");
  assert.match(deployK8sWorkflow, /refusing to publish/);
  assertBefore("Verify image contains no runtime data", "docker push", deployK8sWorkflow);
  assertBefore("Verify image contains no runtime data", "docker/login-action", deployK8sWorkflow);
});

test("Kubernetes deploy workflow keeps minimal permissions on every job", () => {
  const jobsIndex = deployK8sWorkflow.indexOf("\njobs:");
  const buildIndex = deployK8sWorkflow.indexOf("\n  build:");
  const deployIndex = deployK8sWorkflow.indexOf("\n  deploy:");
  assert.ok(jobsIndex >= 0 && buildIndex > jobsIndex && deployIndex > buildIndex, "workflow must define build then deploy jobs");
  const topLevel = deployK8sWorkflow.slice(0, jobsIndex);
  assert.match(topLevel, /^permissions:\s*\{\}$/m);
  const buildJob = deployK8sWorkflow.slice(buildIndex, deployIndex);
  assert.match(buildJob, /permissions:\s*\n\s+contents: read\s*\n\s+packages: write/);
  assert.match(buildJob, /timeout-minutes:\s*\d+/);
  const deployJob = deployK8sWorkflow.slice(deployIndex);
  assert.match(deployJob, /permissions:\s*\{\}/);
  assert.match(deployJob, /timeout-minutes:\s*\d+/);
  assert.doesNotMatch(deployK8sWorkflow, /contents:\s*write/);
  assert.doesNotMatch(deployK8sWorkflow, /write-all/);
  const writeScopes = deployK8sWorkflow.match(/:\s*write\s*$/gm) ?? [];
  assert.equal(writeScopes.length, 1, "only build's packages: write may grant write access");
  assert.match(deployK8sWorkflow, /concurrency:[\s\S]*cancel-in-progress:\s*false/);
});

test("Kubernetes deploy workflow installs kubectl with checksum verification and a never-echoed kubeconfig", () => {
  assert.match(deployK8sWorkflow, /KUBECTL_VERSION:\s*v1\.31\.14/);
  assert.doesNotMatch(deployK8sWorkflow, /KUBECTL_VERSION:\s*v1\.31\.0/);
  assert.ok(deployK8sWorkflow.includes("8791ec7c8966b61420d55103a5fb948de9f0ca3d7306d789734975ad9704bdb0"), "pinned amd64 kubectl SHA-256 missing");
  assert.ok(deployK8sWorkflow.includes("3abb0c2d7121e1833831f56fd857a93de386e76d14b64baf86220d0afe495209"), "pinned arm64 kubectl SHA-256 missing");
  assert.doesNotMatch(deployK8sWorkflow, /kubectl\.sha256/, "checksum must be pinned in the workflow, not fetched at runtime");
  assert.match(deployK8sWorkflow, /sha256sum --check/);
  assert.match(deployK8sWorkflow, /KUBECONFIG_B64:\s+\$\{\{\s*secrets\.K8S_TENANT_ADMIN_KUBECONFIG_B64\s*\}\}/);
  assert.equal((deployK8sWorkflow.match(/secrets\.K8S_TENANT_ADMIN_KUBECONFIG_B64/g) ?? []).length, 1);
  assert.match(deployK8sWorkflow, /printf '%s' "\$KUBECONFIG_B64" \| tr -d /);
  assert.ok(deployK8sWorkflow.includes("[:space:]"), "kubeconfig base64 must strip whitespace before decode");
  assertBefore("umask 077", "base64 --decode", deployK8sWorkflow);
  assertBefore("tr -d '[:space:]'", "base64 --decode", deployK8sWorkflow);
  assert.doesNotMatch(deployK8sWorkflow, /echo[^\n]*KUBECONFIG_B64/);
  assert.doesNotMatch(deployK8sWorkflow, /echo[^\n]*K8S_TENANT_ADMIN_KUBECONFIG_B64/);
});

test("Kubernetes deploy workflow pins third-party actions to full commit SHAs", () => {
  assert.ok(deployK8sWorkflow.includes("actions/checkout@11d5960a326750d5838078e36cf38b85af677262"), "checkout v4.4.0 SHA pin missing");
  assert.ok(deployK8sWorkflow.includes("docker/setup-buildx-action@8d2750c68a42422c14e847fe6c8ac0403b4cbd6f"), "setup-buildx-action v3.12.0 SHA pin missing");
  assert.ok(deployK8sWorkflow.includes("docker/login-action@c94ce9fb468520275223c153574b00df6fe4bcc9"), "login-action v3.7.0 SHA pin missing");
  assert.match(deployK8sWorkflow, /actions\/checkout@[0-9a-f]{40} # v4/);
  assert.match(deployK8sWorkflow, /docker\/setup-buildx-action@[0-9a-f]{40} # v3/);
  assert.match(deployK8sWorkflow, /docker\/login-action@[0-9a-f]{40} # v3/);
  assert.doesNotMatch(deployK8sWorkflow, /uses:\s*(?:actions\/checkout|docker\/setup-buildx-action|docker\/login-action)@v/);
});

test("Kubernetes deploy workflow only sets the image on the existing Deployment and never scales or applies manifests", () => {
  assert.match(deployK8sWorkflow, /K8S_NAMESPACE:\s+nc-fullstack/);
  assert.match(deployK8sWorkflow, /K8S_DEPLOYMENT:\s+nc-chatbot-api/);
  assert.match(deployK8sWorkflow, /K8S_CONTAINER:\s+api/);
  assert.match(deployK8sWorkflow, /kubectl -n "\$K8S_NAMESPACE" set image "deployment\/\$K8S_DEPLOYMENT"/);
  assert.match(deployK8sWorkflow, /kubectl -n "\$K8S_NAMESPACE" rollout status "deployment\/\$K8S_DEPLOYMENT"/);
  assert.doesNotMatch(deployK8sWorkflow, /kubectl scale/);
  assert.doesNotMatch(deployK8sWorkflow, /--replicas/);
  assert.doesNotMatch(deployK8sWorkflow, /kubectl apply/);
  assert.doesNotMatch(deployK8sWorkflow, /create secret generic/);
});

test("Kubernetes deploy workflow captures the previous image and rolls back on failure", () => {
  assert.match(deployK8sWorkflow, /- name: Capture previous image/);
  assert.match(deployK8sWorkflow, /previous_image="\$\(kubectl -n "\$K8S_NAMESPACE" get deployment "\$K8S_DEPLOYMENT" -o json/s);
  assertBefore("Capture previous image", 'set image "deployment/$K8S_DEPLOYMENT"', deployK8sWorkflow);
  assert.match(deployK8sWorkflow, /- name: Roll back on failure\s*\n\s+if: \$\{\{ failure\(\) && steps\.previous\.outputs\.previous_image != '' \}\}/);
  assert.match(deployK8sWorkflow, /PREVIOUS_IMAGE:\s+\$\{\{\s*steps\.previous\.outputs\.previous_image\s*\}\}/);
  assert.ok(deployK8sWorkflow.includes('"${K8S_CONTAINER}=${PREVIOUS_IMAGE}"'), "rollback must set the previous image");
  assert.doesNotMatch(deployK8sWorkflow, /rollout status[^\n]*\|\| true/);
});

test("Kubernetes deploy workflow smoke test validates both corpora exportReady until the deadline", () => {
  assert.match(deployK8sWorkflow, /- name: Smoke deployed API/);
  assert.doesNotMatch(deployK8sWorkflow, /seq 1 20/);
  assert.ok(deployK8sWorkflow.includes("deadline=$(( $(date +%s) + 600 ))"), "smoke budget must align with the 600s rollout timeout");
  assert.match(deployK8sWorkflow, /last_status/);
  assert.match(deployK8sWorkflow, /Last HTTP status/);
  assert.match(deployK8sWorkflow, /3\.5 GB/);
  assert.match(deployK8sWorkflow, /"\$\{API_PUBLIC_URL\}\/ping"/);
  assert.match(deployK8sWorkflow, /\.status == "ok"/);
  assert.match(deployK8sWorkflow, /\.retrieval\.corpora \| length == 2 and all\(\.exportReady == true\)/);
  assert.match(deployK8sWorkflow, /scale-to-zero/);
});

test("PR CI workflow keeps the gate on check plus API smoke without release image build", () => {
  assert.match(prCiWorkflow, /- name: Run build and tests[\s\S]*make check/u);
  assert.match(prCiWorkflow, /- name: Run backend smoke test[\s\S]*make api-smoke/u);
  assert.doesNotMatch(prCiWorkflow, /- name: Build API container/u);
});

test("UI deploy waits for successful Kubernetes API deploy workflow on master", () => {
  assert.match(deployK8sWorkflow, /-\s+'ui\/\*\*'/u);
  assert.match(deployK8sWorkflow, /-\s+'\.github\/workflows\/deploy-ui\.yml'/u);
  assert.match(deployUiWorkflow, /workflow_run:/u);
  assert.match(deployUiWorkflow, /workflows:\s*\n\s*-\s*Deploy API to Kubernetes/u);
  assert.match(deployUiWorkflow, /types:\s*\n\s*-\s*completed/u);
  assert.match(deployUiWorkflow, /if:\s+\$\{\{\s*github\.event\.workflow_run\.conclusion == 'success'\s*\}\}/u);
  assert.match(deployUiWorkflow, /ref:\s+\$\{\{\s*github\.event\.workflow_run\.head_sha\s*\}\}/u);
  assert.doesNotMatch(deployUiWorkflow, /on:\s*\n\s*push:/u);
});

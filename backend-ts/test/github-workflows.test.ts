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
  assert.match(deployK8sWorkflow, /image_tag=\$\{\{\s*github\.sha\s*\}\}/);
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
  assert.match(deployK8sWorkflow, /find \/app.*api\/data/s);
  assert.match(deployK8sWorkflow, /knowledge-manifest\.json/);
  assert.match(deployK8sWorkflow, /refusing to publish/);
  assertBefore("Verify image contains no runtime data", "docker push", deployK8sWorkflow);
});

test("Kubernetes deploy workflow keeps minimal permissions on every job", () => {
  assert.match(deployK8sWorkflow, /permissions:\s*\n\s+contents: read\s*\n\s+packages: write/);
  assert.match(deployK8sWorkflow, /permissions:\s*\n\s+contents: read\s*\n/);
  assert.doesNotMatch(deployK8sWorkflow, /permissions:\s*\n\s+contents: write/);
});

test("Kubernetes deploy workflow installs kubectl with checksum verification and a never-echoed kubeconfig", () => {
  assert.match(deployK8sWorkflow, /kubectl\.sha256/);
  assert.match(deployK8sWorkflow, /sha256sum --check/);
  assert.match(deployK8sWorkflow, /KUBECONFIG_B64:\s+\$\{\{\s*secrets\.K8S_TENANT_ADMIN_KUBECONFIG_B64\s*\}\}/);
  assert.match(deployK8sWorkflow, /printf '%s' "\$KUBECONFIG_B64" \| base64 --decode/);
  assert.doesNotMatch(deployK8sWorkflow, /\$\{\{\s*secrets\.K8S_TENANT_ADMIN_KUBECONFIG_B64\s*\}\}[^\n]*\n[^\n]*echo/u);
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
});

test("Kubernetes deploy workflow smoke test validates both corpora exportReady over 20 attempts", () => {
  assert.match(deployK8sWorkflow, /- name: Smoke deployed API/);
  assert.match(deployK8sWorkflow, /seq 1 20/);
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
  assert.match(deployUiWorkflow, /workflow_run:/u);
  assert.match(deployUiWorkflow, /workflows:\s*\n\s*-\s*Deploy API to Kubernetes/u);
  assert.match(deployUiWorkflow, /types:\s*\n\s*-\s*completed/u);
  assert.match(deployUiWorkflow, /if:\s+\$\{\{\s*github\.event\.workflow_run\.conclusion == 'success'\s*\}\}/u);
  assert.match(deployUiWorkflow, /ref:\s+\$\{\{\s*github\.event\.workflow_run\.head_sha\s*\}\}/u);
  assert.doesNotMatch(deployUiWorkflow, /on:\s*\n\s*push:/u);
});

import { createHash } from "node:crypto";
import { applyManifest, execCommand, getVarsOnServer, step } from "ramm";

import { checkDeploymentInput, createDeployment, namespace, sourceImage } from "./deploy.ts";

const input = await getVarsOnServer<unknown>();
checkDeploymentInput(input);
const kubeconfig = "/etc/rancher/k3s/k3s.yaml";
const kubectl = `kubectl --kubeconfig=${kubeconfig}`;
if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error("This OCI image requires a native Linux amd64 node");
}
const checksum = createHash("sha256").update(Buffer.from(await Bun.file(input.archive).arrayBuffer())).digest("hex");
if (checksum !== input.checksum) {
  throw new Error("Uploaded OCI checksum did not match");
}
step("check ainep infrastructure");
await execCommand(`${kubectl} -n ${namespace} get service/ainep secret/ainep-gateway certificate/ainep`, { silent: true });
await execCommand(`${kubectl} -n ${namespace} wait --for=condition=Ready certificate/ainep --timeout=5m`);
step("import ainep OCI");
await execCommand(`k3s ctr --namespace k8s.io images import ${input.archive}`);
await execCommand(`k3s ctr --namespace k8s.io images tag --force ${sourceImage} ${input.image}`);
step("apply ainep deployment");
await applyManifest(createDeployment(input), { namespace, kubeconfig });
await execCommand(`${kubectl} -n ${namespace} rollout status deployment/ainep --timeout=5m`);

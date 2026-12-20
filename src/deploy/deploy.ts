import { createHash } from "node:crypto";
import type { KubeResource } from "ramm";

export const gatewayHost = "ainep.utftu.com";
export const namespace = "ainep";
export const authPath = "/apps/ainep/auth";
export const sourceImage = "docker.io/library/ainep:0.3.0";

export type DeploymentInput = { archive: string; checksum: string; manifest: string; image: string };

function checkDigest(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 64) {
    return false;
  }
  for (const char of value) {
    if (!"0123456789abcdef".includes(char)) {
      return false;
    }
  }
  return true;
}

export function checkDeploymentInput(value: unknown): asserts value is DeploymentInput {
  if (value === null || typeof value !== "object") {
    throw new Error("Invalid deployment artifact descriptor");
  }
  const input = value as DeploymentInput;
  if (!checkDigest(input.checksum) || !checkDigest(input.manifest) ||
    input.archive !== `/apps/ainep/releases/${input.checksum}.oci.tar` ||
    input.image !== `${sourceImage}-${input.manifest}`) {
    throw new Error("Invalid deployment artifact descriptor");
  }
}

async function readArchiveJson(path: string, { name, digest }: { name: string; digest?: string }): Promise<any> {
  const child = Bun.spawn(["tar", "-xOf", path, name], { stdout: "pipe", stderr: "ignore" });
  const reader = child.stdout.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      size += chunk.value.byteLength;
      if (size > 131072) {
        throw new Error("OCI metadata is too large");
      }
      chunks.push(chunk.value);
    }
    if (await child.exited !== 0) {
      throw new Error("Cannot read OCI metadata");
    }
    const content = Buffer.concat(chunks, size);
    if (digest !== undefined && createHash("sha256").update(content).digest("hex") !== digest) {
      throw new Error("OCI metadata digest did not match");
    }
    return JSON.parse(content.toString("utf8"));
  } catch {
    throw new Error("Cannot validate OCI metadata");
  } finally {
    child.kill();
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    await child.exited;
  }
}

export async function readArtifact(path: string): Promise<DeploymentInput> {
  const layout = await readArchiveJson(path, { name: "oci-layout" });
  const index = await readArchiveJson(path, { name: "index.json" });
  if (layout.imageLayoutVersion !== "1.0.0" || index.schemaVersion !== 2 || !Array.isArray(index.manifests) || index.manifests.length !== 1) {
    throw new Error("Expected one OCI image without attestations");
  }
  const descriptor = index.manifests[0];
  const digest = descriptor?.digest;
  if (descriptor?.mediaType !== "application/vnd.oci.image.manifest.v1+json" ||
    typeof digest !== "string" || !digest.startsWith("sha256:") || !checkDigest(digest.slice(7)) ||
    descriptor.annotations?.["io.containerd.image.name"] !== sourceImage) {
    throw new Error("Unsupported OCI image name or manifest");
  }
  const manifest = await readArchiveJson(path, { name: `blobs/sha256/${digest.slice(7)}`, digest: digest.slice(7) });
  const configDigest = manifest.config?.digest;
  if (typeof configDigest !== "string" || !configDigest.startsWith("sha256:") || !checkDigest(configDigest.slice(7))) {
    throw new Error("Invalid OCI config digest");
  }
  const config = await readArchiveJson(path, { name: `blobs/sha256/${configDigest.slice(7)}`, digest: configDigest.slice(7) });
  if (config.os !== "linux" || config.architecture !== "amd64" || config.config?.User !== "1000:1000" ||
    JSON.stringify(config.config?.Entrypoint) !== JSON.stringify(["bun", "/app/ainep.js"])) {
    throw new Error("Expected the ainep Linux amd64 runtime with UID 1000");
  }
  if (config.config.Labels?.["com.utftu.ainep.antigravity-worker"] !== "1") {
    throw new Error("Rebuild the OCI archive with the Antigravity worker before deployment");
  }
  if (config.config.Labels?.["com.utftu.ainep.codex-worker"] !== "1") {
    throw new Error("Rebuild the OCI archive with the Codex usage worker before deployment");
  }
  const checksum = createHash("sha256").update(Buffer.from(await Bun.file(path).arrayBuffer())).digest("hex");
  return { archive: `/apps/ainep/releases/${checksum}.oci.tar`, checksum, manifest: digest.slice(7), image: `${sourceImage}-${digest.slice(7)}` };
}

function createProbeCommand(path: string): string[] {
  // Bun uses the Host header to verify the certificate when dialing a loopback URL.
  const probe = `try {
    const response = await fetch("https://127.0.0.1:8443${path}", {
      method: "HEAD",
      headers: { host: "${gatewayHost}" },
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
    if (response.status !== 200) {
      console.error("Health probe HTTP status", response.status);
      process.exit(1);
    }
  } catch (error) {
    console.error("Health probe failed", error.code ?? error.name);
    process.exit(1);
  }`;
  return ["bun", "--eval", probe];
}

export function createDeployment(input: DeploymentInput): KubeResource[] {
  checkDeploymentInput(input);
  return [{
    apiVersion: "apps/v1", kind: "Deployment", metadata: { name: namespace },
    spec: {
      replicas: 1, strategy: { type: "Recreate" }, selector: { matchLabels: { app: namespace } },
      template: {
        metadata: { labels: { app: namespace } },
        spec: {
          nodeSelector: { "kubernetes.io/hostname": "ceph" },
          enableServiceLinks: false, automountServiceAccountToken: false, terminationGracePeriodSeconds: 60,
          securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true },
          containers: [{
            name: namespace, image: input.image, imagePullPolicy: "Never",
            env: [
              { name: "GATEWAY_TOKEN", valueFrom: { secretKeyRef: { name: "ainep-gateway", key: "GATEWAY_TOKEN" } } },
              { name: "GATEWAY_HOST", value: "0.0.0.0" }, { name: "GATEWAY_PORT", value: "8443" },
              { name: "AINEP_AUTH_DIR", value: "/data" }, { name: "TLS_CERT_FILE", value: "/run/tls/tls.crt" },
              { name: "TLS_KEY_FILE", value: "/run/tls/tls.key" }, { name: "SHUTDOWN_GRACE_MS", value: "25000" },
              { name: "GATEWAY_MAX_IN_FLIGHT", value: "16" }, { name: "GATEWAY_REQUEST_TIMEOUT_MS", value: "600000" },
            ],
            resources: { requests: { memory: "64Mi", cpu: "50m" } },
            ports: [{ name: "https", containerPort: 8443 }],
            // The public certificate is verified against its DNS name even though the socket is local.
            livenessProbe: { exec: { command: createProbeCommand("/ping") }, periodSeconds: 15, timeoutSeconds: 5 },
            readinessProbe: { exec: { command: createProbeCommand("/ready") }, periodSeconds: 5, timeoutSeconds: 5 },
            startupProbe: { exec: { command: createProbeCommand("/ping") }, periodSeconds: 2, timeoutSeconds: 5, failureThreshold: 30 },
            volumeMounts: [{ name: "auth", mountPath: "/data" }, { name: "tls", mountPath: "/run/tls", readOnly: true }],
          }, {
            name: "antigravity", image: input.image, imagePullPolicy: "Never",
            args: ["antigravity-worker"], workingDir: "/tmp",
            readinessProbe: {
              exec: { command: ["bun", "-e", 'process.exit((await fetch("http://127.0.0.1:8445/ready", {method:"HEAD",redirect:"error"})).ok ? 0 : 1)'] },
              periodSeconds: 10, timeoutSeconds: 3,
            },
            securityContext: { readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
            resources: { requests: { cpu: "50m", memory: "128Mi" } },
            volumeMounts: [
              { name: "antigravity-home", mountPath: "/home/bun" },
              { name: "antigravity-tmp", mountPath: "/tmp" },
            ],
          }, {
            name: "codex", image: input.image, imagePullPolicy: "Never",
            args: ["codex-worker"], workingDir: "/tmp",
            env: [
              { name: "HOME", value: "/home/bun" }, { name: "CODEX_HOME", value: "/home/bun/.codex" },
              { name: "SSL_CERT_FILE", value: "/etc/ssl/certs/ca-certificates.crt" },
            ],
            readinessProbe: {
              exec: { command: ["bun", "-e", 'process.exit((await fetch("http://127.0.0.1:8446/ready", {method:"HEAD",redirect:"error"})).ok ? 0 : 1)'] },
              periodSeconds: 10, timeoutSeconds: 3,
            },
            securityContext: { readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
            resources: { requests: { cpu: "20m", memory: "64Mi" }, limits: { memory: "512Mi" } },
            volumeMounts: [
              { name: "codex-home", mountPath: "/home/bun" },
              { name: "codex-tmp", mountPath: "/tmp" },
            ],
          }],
          volumes: [
            { name: "codex-home", hostPath: { path: "/apps/ainep/codex", type: "Directory" } },
            { name: "codex-tmp", emptyDir: { sizeLimit: "128Mi" } },
            { name: "antigravity-home", hostPath: { path: "/apps/ainep/antigravity", type: "Directory" } },
            { name: "antigravity-tmp", emptyDir: { sizeLimit: "256Mi" } },
            { name: "auth", hostPath: { path: authPath, type: "Directory" } },
            { name: "tls", secret: { secretName: "ainep-tls", defaultMode: 0o444 } },
          ],
        },
      },
    },
  }];
}

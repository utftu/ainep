import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkDeploymentInput, createDeployment, readArtifact, sourceImage } from "./deploy.ts";

async function createArchive(directory: string, architecture: string): Promise<string> {
  const root = join(directory, architecture);
  await mkdir(join(root, "blobs/sha256"), { recursive: true });
  const config = JSON.stringify({ os: "linux", architecture, config: { Labels: { "com.utftu.ainep.antigravity-worker": "1", "com.utftu.ainep.codex-worker": "1" }, User: "1000:1000", Entrypoint: ["bun", "/app/ainep.js"] } });
  const configHash = createHash("sha256").update(config).digest("hex");
  const manifest = JSON.stringify({ config: { digest: `sha256:${configHash}` }, layers: [] });
  const manifestHash = createHash("sha256").update(manifest).digest("hex");
  await Promise.all([
    writeFile(join(root, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}'),
    writeFile(join(root, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [{
      mediaType: "application/vnd.oci.image.manifest.v1+json", digest: `sha256:${manifestHash}`,
      annotations: { "io.containerd.image.name": sourceImage },
    }] })),
    writeFile(join(root, "blobs/sha256", configHash), config),
    writeFile(join(root, "blobs/sha256", manifestHash), manifest),
  ]);
  const archive = join(directory, `${architecture}.oci.tar`);
  const child = Bun.spawn(["tar", "-cf", archive, "-C", root, "oci-layout", "index.json", "blobs"], { stderr: "ignore" });
  expect(await child.exited).toBe(0);
  return archive;
}

test("deployment validates a synthetic OCI artifact and derives its immutable image tag", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainep-artifact-"));
  try {
    const path = await createArchive(directory, "amd64");
    const input = await readArtifact(path);
    expect(input.checksum).toBe(createHash("sha256").update(Buffer.from(await Bun.file(path).arrayBuffer())).digest("hex"));
    expect(input.image).toBe(`${sourceImage}-${input.manifest}`);
    checkDeploymentInput(input);
    const [deployment] = createDeployment(input);
    expect(deployment).toMatchObject({ spec: { replicas: 1, strategy: { type: "Recreate" } } });
    const pod = (deployment!.spec as any).template.spec;
    expect(pod.nodeSelector).toEqual({ "kubernetes.io/hostname": "ceph" });
    expect(pod.terminationGracePeriodSeconds).toBe(60);
    expect(pod.securityContext).not.toHaveProperty("fsGroup");
    expect(pod.containers[0].imagePullPolicy).toBe("Never");
    expect(pod.containers[0].ports).toEqual([{ name: "https", containerPort: 8443 }]);
    expect(pod.containers[0].env[0].valueFrom.secretKeyRef).toEqual({ name: "ainep-gateway", key: "GATEWAY_TOKEN" });
    expect(pod.automountServiceAccountToken).toBe(false);
    const worker = pod.containers[1];
    expect(worker.image).toBe(input.image);
    expect(worker.args).toEqual(["antigravity-worker"]);
    expect(worker.env).toBeUndefined();
    expect(worker.ports).toBeUndefined();
    expect(worker.volumeMounts.map((volume: any) => volume.mountPath)).toEqual(["/home/bun", "/tmp"]);
    expect(worker.securityContext.capabilities.drop).toEqual(["ALL"]);
    const codex = pod.containers[2];
    expect(codex).toMatchObject({
      name: "codex", image: input.image, args: ["codex-worker"], imagePullPolicy: "Never",
      securityContext: { readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
    });
    expect(codex.ports).toBeUndefined();
    expect(codex.env.every((item: any) => item.valueFrom === undefined)).toBe(true);
    expect(codex.volumeMounts.map((volume: any) => volume.name)).toEqual(["codex-home", "codex-tmp"]);
    expect(pod.volumes).toContainEqual({ name: "codex-home", hostPath: { path: "/apps/ainep/codex", type: "Directory" } });
    expect(JSON.stringify(pod.containers.slice(0, 2))).not.toContain("codex-home");
    for (const [probe, path] of [["startupProbe", "/ping"], ["livenessProbe", "/ping"], ["readinessProbe", "/ready"]] as const) {
      const command = pod.containers[0][probe].exec.command;
      expect(command.slice(0, 2)).toEqual(["bun", "--eval"]);
      expect(command[2]).toContain(`https://127.0.0.1:8443${path}`);
      expect(command[2]).toContain('host: "ainep.utftu.com"');
      expect(command[2]).toContain('redirect: "manual"');
    }
    expect(JSON.stringify(pod)).not.toContain("rejectUnauthorized");
    await expect(readArtifact(await createArchive(directory, "arm64"))).rejects.toThrow("amd64");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("artifact descriptors cannot inject shell arguments, destinations or a different image", () => {
  const input = { checksum: "a".repeat(64), manifest: "b".repeat(64), archive: `/apps/ainep/releases/${"a".repeat(64)}.oci.tar`, image: `${sourceImage}-${"b".repeat(64)}` };
  for (const value of [undefined, null, [], { ...input, archive: "/tmp/other" }, { ...input, checksum: "$(synthetic)" }, { ...input, image: "foreign:latest" }]) {
    expect(() => checkDeploymentInput(value)).toThrow("Invalid deployment artifact descriptor");
  }
});

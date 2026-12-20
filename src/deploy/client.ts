import { dirname, join } from "node:path";
import { buildAndRunOverSsh, Context, copyFilesToServer, execCommandOverSsh, passVarsToServer, quoteShell } from "ramm";

import { createDeployment, readArtifact } from "./deploy.ts";

const cephAddress = "31.220.44.124";
const args = Bun.argv.slice(2);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log("Usage: bun run deploy [--plan | --help]\nDeploy the local OCI archive to ceph. --plan prints the target and Deployment without SSH.");
  process.exit(0);
}
if (args.length > 1 || (args.length === 1 && args[0] !== "--plan")) {
  throw new Error("Unsupported deployment arguments. Use --help.");
}
const path = join(import.meta.dir, "../../dist/ainep-0.3.0-linux-amd64.oci.tar");
const input = await readArtifact(path);
if (args[0] === "--plan") {
  console.log(JSON.stringify({ target: cephAddress, ...input, resources: createDeployment(input) }, undefined, 2));
  process.exit(0);
}
const context = new Context({ address: cephAddress, user: "root" });
await execCommandOverSsh(
  `test -d ${quoteShell(dirname(input.archive))} && test -d /apps/ainep/antigravity && test -d /apps/ainep/codex || { echo 'Missing ainep infrastructure directories. Run bun settings/ceph/client.ts in ramm first.' >&2; exit 1; }`,
  context,
);
// copyFilesToServer inserts the local rsync source into a shell command without quoting it.
await copyFilesToServer(quoteShell(path), input.archive, context);
await passVarsToServer(input, context);
await buildAndRunOverSsh({ entrypoint: join(import.meta.dir, "server.ts"), context });

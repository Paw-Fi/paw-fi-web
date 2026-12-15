import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// Only installed into the disposable runner's private PATH. Supabase supplies
// the ports; this keeps the official CLI's containers off external interfaces.
export function loopbackDockerArgs(args) {
  const command = args[0] === "container" ? args[1] : args[0];
  if (command !== "create" && command !== "run") return args;

  const updated = [...args];
  for (let index = 1; index < args.length; index++) {
    const option = args[index];
    if (option !== "-p" && option !== "--publish") continue;
    const ports = args[++index]?.split(":") ?? [];
    assert(ports.length === 2 || (ports.length === 3 && ports[0] === "0.0.0.0"),
      "Review unexpected port syntax before running the local stack");
    updated[index] = `127.0.0.1:${ports.slice(-2).join(":")}`;
  }
  return updated;
}

export function forwardDocker(binary) {
  const result = spawnSync(binary, loopbackDockerArgs(process.argv.slice(2)), { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

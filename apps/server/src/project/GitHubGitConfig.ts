import { ProjectIntegrationsError } from "@t3tools/contracts/projectIntegrations";
import { gitHubHeaderKeys } from "@t3tools/shared/projectGitHubEnvironment";
import * as Effect from "effect/Effect";
import type * as ProcessRunner from "../processRunner.ts";

export const readGitHubGitConfig = Effect.fn("ProjectGitHub.readGitConfig")(function* (
  process: ProcessRunner.ProcessRunner["Service"],
  cwd: string,
  env?: NodeJS.ProcessEnv,
) {
  const read = (args: ReadonlyArray<string>) =>
    process
      .run({
        command: "git",
        args,
        cwd,
        ...(env === undefined ? {} : { env }),
        timeout: "5 seconds",
        maxOutputBytes: 64_000,
        outputMode: "error",
      })
      .pipe(Effect.mapError(() => new ProjectIntegrationsError({ code: "credentials" })));
  const headers = yield* read([
    "config",
    "--null",
    "--name-only",
    "--get-regexp",
    "^http[.].*[.]extraheader$",
  ]);
  const headerKeys = gitHubHeaderKeys(headers.stdout);
  if (
    (headers.code !== 0 && headers.code !== 1) ||
    headers.stdoutInvalidUtf8 ||
    headerKeys === null
  )
    return yield* new ProjectIntegrationsError({ code: "credentials" });
  const remotes = yield* read([
    "config",
    "--null",
    "--get-regexp",
    "^(remote|submodule)[.].*[.]url$",
  ]);
  if ((remotes.code !== 0 && remotes.code !== 1) || remotes.stdoutInvalidUtf8)
    return yield* new ProjectIntegrationsError({ code: "credentials" });
  const aliases = new Map<string, string[]>();
  for (const entry of remotes.stdout.split("\0")) {
    const url = entry.slice(entry.indexOf("\n") + 1);
    const match = /^(git@([a-z0-9_.-]+):|ssh:\/\/git@([a-z0-9_.-]+)(?::\d+)?\/)/i.exec(url);
    if (!match) continue;
    const host = (match[2] ?? match[3])!;
    const prefixes = aliases.get(host) ?? [];
    prefixes.push(match[1]!);
    aliases.set(host, prefixes);
  }
  const sshPrefixes: string[] = [];
  for (const [host, prefixes] of aliases) {
    if (["github.com", "ssh.github.com"].includes(host.toLowerCase())) {
      sshPrefixes.push(...prefixes);
      continue;
    }
    const resolved = yield* process
      .run({
        command: "ssh",
        args: ["-G", `git@${host}`],
        ...(env === undefined ? {} : { env }),
        timeout: "5 seconds",
        maxOutputBytes: 64_000,
        outputMode: "error",
      })
      .pipe(Effect.mapError(() => new ProjectIntegrationsError({ code: "credentials" })));
    if (resolved.code !== 0 || resolved.stdoutInvalidUtf8)
      return yield* new ProjectIntegrationsError({ code: "credentials" });
    const hostname = /^hostname\s+(\S+)/m.exec(resolved.stdout)?.[1]?.toLowerCase();
    if (hostname === "github.com" || hostname === "ssh.github.com") sshPrefixes.push(...prefixes);
  }
  return { headerKeys, sshPrefixes };
});

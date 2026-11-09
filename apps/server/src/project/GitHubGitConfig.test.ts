import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";
import * as ProcessRunner from "../processRunner.ts";
import { readGitHubGitConfig } from "./GitHubGitConfig.ts";

const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

it.effect(
  "clears fork headers and resolves GitHub SSH aliases without rewriting other hosts",
  () => {
    const process = ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.succeed(
          input.command === "ssh"
            ? output(
                `hostname ${input.args[1] === "git@github-work" ? "github.com" : "gitlab.com"}\n`,
              )
            : input.args.includes("--name-only")
              ? output(
                  "http.https://github.com/acme/fork.git.extraheader\0http.https://gitlab.com/.extraheader\0",
                )
              : output(
                  "remote.origin.url\ngit@github-work:acme/app.git\0remote.gitlab.url\ngit@gitlab-work:acme/app.git\0submodule.shared.url\nssh://git@github.com:22/acme/shared.git\0",
                ),
        ),
    });
    return Effect.gen(function* () {
      expect(yield* readGitHubGitConfig(process, "/workspace")).toEqual({
        headerKeys: ["http.https://github.com/acme/fork.git.extraheader"],
        sshPrefixes: ["git@github-work:", "ssh://git@github.com:22/"],
      });
    });
  },
);

it.effect.each(["invalid-config", "embedded-secret", "unresolved-alias"] as const)(
  "stops conflicting authentication without using machine credentials: %s",
  (scenario) => {
    const process = ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.succeed(
          scenario === "invalid-config"
            ? output("", 128)
            : input.command === "ssh"
              ? output("", 255)
              : input.args.includes("--name-only")
                ? output(
                    scenario === "embedded-secret"
                      ? "http.https://user:private@github.com/.extraheader\0"
                      : "",
                  )
                : output("remote.origin.url\ngit@github-work:acme/app.git\0"),
        ),
    });
    return Effect.gen(function* () {
      expect((yield* readGitHubGitConfig(process, "/workspace").pipe(Effect.flip)).code).toBe(
        "credentials",
      );
    });
  },
);

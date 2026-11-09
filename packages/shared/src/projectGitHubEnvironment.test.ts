import { expect, it } from "vite-plus/test";
import {
  projectGitHubEnvironment,
  gitHubHeaderKeys,
  projectGitHubEnvironmentKey,
} from "./projectGitHubEnvironment.ts";

it("isolates GitHub authentication without embedding the token in Git configuration", () => {
  const base = {
    GH_TOKEN: "global",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "/repo",
  };
  const first = projectGitHubEnvironment(
    base,
    { token: "private-alice", repository: "alice/app" },
    "linux",
  );
  const second = projectGitHubEnvironment(
    base,
    { token: "private-bob", repository: "bob/app" },
    "linux",
  );
  expect(first.GH_TOKEN).toBe("private-alice");
  expect(second.GH_TOKEN).toBe("private-bob");
  expect(base.GH_TOKEN).toBe("global");
  expect(first.GIT_CONFIG_KEY_1).toBe("credential.https://github.com.helper");
  expect(first.GIT_CONFIG_VALUE_1).toBe("");
  expect(Object.values(first).filter((value) => value?.includes("private-alice"))).toEqual([
    "private-alice",
    "private-alice",
  ]);
  expect(projectGitHubEnvironment(base, null, "linux").GH_TOKEN).toBe("global");
  const headers = gitHubHeaderKeys(
    "http.https://github.com/acme/fork.git.extraheader\0http.https://gitlab.com/.extraheader\0",
  );
  expect(headers).toEqual(["http.https://github.com/acme/fork.git.extraheader"]);
  expect(gitHubHeaderKeys("http.https://user:private@github.com/.extraheader\0")).toBeNull();
  const prefixes = ["git@github-work:"];
  const extended = projectGitHubEnvironment(
    base,
    {
      token: "private-alice",
      repository: "alice/app",
      headerKeys: headers!,
      sshPrefixes: prefixes,
    },
    "linux",
  );
  expect(Object.values(extended)).toContain("http.https://github.com/acme/fork.git.extraheader");
  expect(Object.values(extended)).toContain("ssh://git@github.com:22/");
  expect(Object.values(extended)).toContain("git@github-work:");
  expect(
    projectGitHubEnvironmentKey({
      token: "private-alice",
      repository: "alice/app",
      fingerprint: "alice",
    }),
  ).not.toEqual(
    projectGitHubEnvironmentKey({
      token: "private-alice",
      repository: "alice/app",
      fingerprint: "alice",
      headerKeys: headers!,
    }),
  );
});

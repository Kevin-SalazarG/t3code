import { describe, expect, it } from "vite-plus/test";
import { withAgentDeviceEnvironment, withProjectGitHubEnvironment } from "./mcpSession.ts";

describe("device CLI environment", () => {
  it("preserves provider credentials and commands while routing devices to the owned daemon", () => {
    const environment = withAgentDeviceEnvironment(
      { PATH: "/provider/bin:/usr/bin", PROVIDER_KEY: "fixture" },
      {
        agentDeviceEnvironment: {
          PATH: "/t3/device/bin",
          PATH_SEPARATOR: ":",
          AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
          AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
        },
      },
    );
    expect(environment).toEqual({
      PATH: "/t3/device/bin:/provider/bin:/usr/bin",
      PROVIDER_KEY: "fixture",
      AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
    });
  });

  it("does not grant CLI access when device access was not supplied", () => {
    const environment = { PATH: "/usr/bin", PROVIDER_KEY: "fixture" };
    expect(withAgentDeviceEnvironment(environment, undefined)).toBe(environment);
    expect(withAgentDeviceEnvironment(environment, {})).toBe(environment);
  });
});

it("isolates project CLI credentials and restores the provider environment when unlinked", () => {
  const base = { GH_TOKEN: "global", PATH: "/provider/bin", GIT_CONFIG_COUNT: "0" };
  const alice = withProjectGitHubEnvironment(
    base,
    { projectGitHub: { token: "private-alice", repository: "alice/app", fingerprint: "alice" } },
    "linux",
  );
  const bob = withProjectGitHubEnvironment(
    base,
    { projectGitHub: { token: "private-bob", repository: "bob/app", fingerprint: "bob" } },
    "linux",
  );
  expect(alice.GH_TOKEN).toBe("private-alice");
  expect(bob.GH_TOKEN).toBe("private-bob");
  expect(alice.GH_REPO).toBe("alice/app");
  expect(withProjectGitHubEnvironment(base, { projectGitHub: null }, "linux").GH_TOKEN).toBe(
    "global",
  );
  expect(base.GH_TOKEN).toBe("global");
  expect(withProjectGitHubEnvironment(base, undefined, "linux")).toBe(base);
});

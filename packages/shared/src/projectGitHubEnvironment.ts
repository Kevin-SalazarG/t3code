import { gitConfigEnv } from "./gitConfigEnv.ts";

export interface ProjectGitHubEnvironment {
  readonly token: string;
  readonly repository: string | null;
  readonly headerKeys?: ReadonlyArray<string>;
  readonly sshPrefixes?: ReadonlyArray<string>;
  readonly blocked?: boolean;
}

// The helper reads the process token; credentials never enter argv or repository configuration.
const helper = `!f() { if test "$1" = get; then printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"; fi; }; f`;

export function projectGitHubEnvironment(
  base: NodeJS.ProcessEnv,
  binding: ProjectGitHubEnvironment | null,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (binding === null)
    return {
      GH_TOKEN: base.GH_TOKEN ?? "",
      GITHUB_TOKEN: base.GITHUB_TOKEN ?? "",
      GH_HOST: base.GH_HOST ?? "github.com",
      GH_REPO: base.GH_REPO ?? "",
      GIT_CONFIG_COUNT: base.GIT_CONFIG_COUNT ?? "0",
      GIT_CONFIG_PARAMETERS: base.GIT_CONFIG_PARAMETERS ?? "",
    };
  const env: NodeJS.ProcessEnv = { ...base };
  const extra: NodeJS.ProcessEnv = {
    GH_TOKEN: binding.token,
    GITHUB_TOKEN: binding.token,
    GH_HOST: "github.com",
    GH_REPO: binding.repository ?? "",
    GH_PROMPT_DISABLED: "1",
    GH_DEBUG: "",
    GIT_TRACE: "",
    GIT_TRACE_CURL: "",
    GIT_CURL_VERBOSE: "",
    GIT_TRACE_REDACT: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const entries: Array<readonly [string, string]> = [
    ["credential.https://github.com.helper", ""],
    ["credential.https://github.com.helper", helper],
    ["http.https://github.com/.extraHeader", ""],
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com:22/"],
    ["url.https://github.com/.insteadOf", "ssh://git@ssh.github.com:443/"],
  ];
  if (binding.repository !== null) {
    entries.push(
      [`http.https://github.com/${binding.repository}/.extraHeader`, ""],
      [`http.https://github.com/${binding.repository}.git/.extraHeader`, ""],
    );
  }
  for (const key of binding.headerKeys ?? []) entries.push([key, ""]);
  for (const prefix of binding.sshPrefixes ?? [])
    entries.push(["url.https://github.com/.insteadOf", prefix]);
  if (binding.blocked)
    for (const protocol of ["http", "https", "ssh", "git"])
      entries.push([`protocol.${protocol}.allow`, "never"]);
  if (base.GIT_CONFIG_PARAMETERS) {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    extra.GIT_CONFIG_PARAMETERS = `${base.GIT_CONFIG_PARAMETERS} ${entries.map(([key, value]) => `${quote(key)}=${quote(value)}`).join(" ")}`;
  }
  for (const [key, value] of entries) {
    const next = gitConfigEnv(env, key, value, platform);
    Object.assign(extra, next);
    Object.assign(env, next);
  }
  return extra;
}

export function gitHubHeaderKeys(output: string): ReadonlyArray<string> | null {
  const keys: string[] = [];
  for (const key of output.split("\0").filter(Boolean)) {
    const match = /^http\.(.+)\.extraheader$/i.exec(key);
    if (!match) continue;
    try {
      const url = new URL(match[1]!);
      if (url.hostname.toLowerCase() !== "github.com") continue;
      if (url.username || url.password || url.search || url.hash) return null;
      keys.push(key);
    } catch {
      continue;
    }
  }
  return keys;
}

export function projectGitHubEnvironmentKey(
  binding: (ProjectGitHubEnvironment & { readonly fingerprint: string }) | null | undefined,
): string | null {
  return binding == null
    ? null
    : JSON.stringify({
        fingerprint: binding.fingerprint,
        repository: binding.repository,
        headerKeys: binding.headerKeys ?? [],
        sshPrefixes: binding.sshPrefixes ?? [],
        blocked: binding.blocked ?? false,
      });
}

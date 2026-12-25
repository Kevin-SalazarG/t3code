import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Context from "effect/Context";
import { ProjectIntegrationsError } from "@t3tools/contracts/projectIntegrations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type { ProjectGitHubCredentials } from "./ProjectGitHubCredentials.ts";

const expectedProjectCredential = Context.Reference<string | null | undefined>(
  "t3/project/expectedGitHubCredential",
  { defaultValue: () => undefined },
);

export const projectGitHubCredentialKey = (binding: { readonly fingerprint: string }) =>
  binding.fingerprint;

export function bindProjectGitHub<T extends object, E>(
  api: T,
  credentials: ProjectGitHubCredentials["Service"],
  failure: (error: ProjectIntegrationsError, cwd: string) => E,
  methods?: ReadonlySet<string>,
  snapshot?: { readonly expected: string | null },
): T {
  const wrapped = new Map<PropertyKey, unknown>();
  return new Proxy(api, {
    get(target, key) {
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== "function" || (methods !== undefined && !methods.has(String(key))))
        return member;
      if (!wrapped.has(key))
        wrapped.set(key, (...args: ReadonlyArray<unknown>) => {
          // Driver methods retain their declared Effect channels through this adapter wrapper.
          const call = member as (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown, E>;
          const result = call.call(target, ...args);
          const input = args[0];
          if (!Predicate.isObject(input) || typeof input.cwd !== "string") return result;
          if (typeof input.host === "string" && input.host.toLowerCase() !== "github.com")
            return result;
          const cwd = input.cwd;
          if (snapshot !== undefined)
            return result.pipe(Effect.provideService(expectedProjectCredential, snapshot.expected));
          return Effect.gen(function* () {
            const binding = yield* credentials
              .forDirectory(cwd)
              .pipe(Effect.mapError((error) => failure(error, cwd)));
            const expected = yield* expectedProjectCredential;
            const actual = Option.isSome(binding)
              ? projectGitHubCredentialKey(binding.value)
              : null;
            if (expected !== undefined && expected !== actual)
              return yield* Effect.fail(
                failure(new ProjectIntegrationsError({ code: "credentials" }), cwd),
              );
            if (Option.isNone(binding)) return yield* result;
            return yield* result.pipe(
              Effect.provideService(SourceControlHost.ProjectCredential, {
                host: "github.com",
                account: binding.value.account,
                repository: binding.value.repository,
                token: binding.value.token,
                fingerprint: binding.value.fingerprint,
              }),
            );
          });
        });
      return wrapped.get(key);
    },
  });
}

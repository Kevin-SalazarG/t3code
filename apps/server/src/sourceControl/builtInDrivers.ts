import type {
  SourceControlDriver,
  SourceControlDriverInstance,
} from "@t3tools/source-control-core/server/driver";
import { SourceControlProviderError } from "@t3tools/contracts";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Option from "effect/Option";
import * as ProjectGitHub from "../project/ProjectGitHubCredentials.ts";
import { bindProjectGitHub } from "../project/bindProjectGitHub.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSourceControlHost from "./ServerSourceControlHost.ts";
import { BUILT_IN_SOURCE_CONTROL_DRIVER_LIST } from "./sourceControlDefinitions.ts";

export interface SourceControlDriverEntry {
  readonly driver: Pick<SourceControlDriver, "kind" | "definition">;
  readonly instance: SourceControlDriverInstance;
}

/** Every driver's instance, in registry order. Everything that reads a host reads it here. */
export class SourceControlDrivers extends Context.Service<
  SourceControlDrivers,
  ReadonlyArray<SourceControlDriverEntry>
>()("t3/sourceControl/builtInDrivers/SourceControlDrivers") {}

/** Drivers offered only while their feature flag is on. */
const FLAGGED_DRIVERS: Readonly<Record<string, "tanstackSource">> = {
  "tanstack-source": "tanstackSource",
};

const make = Effect.gen(function* () {
  const flags = yield* FeatureFlags.FeatureFlags;
  const drivers = BUILT_IN_SOURCE_CONTROL_DRIVER_LIST.filter((driver) => {
    const flag = FLAGGED_DRIVERS[driver.kind];
    return flag === undefined || flags[flag];
  });
  const github = yield* Effect.serviceOption(ProjectGitHub.ProjectGitHubCredentials);
  return yield* Effect.forEach(drivers, (driver) =>
    driver.make.pipe(
      Effect.map((instance) => {
        if (driver.kind !== "github" || Option.isNone(github)) return { driver, instance };
        return {
          driver,
          instance: {
            ...instance,
            sourceControl: bindProjectGitHub(
              instance.sourceControl,
              github.value,
              (error, cwd) =>
                new SourceControlProviderError({
                  provider: driver.kind,
                  operation: "projectCredential",
                  cwd,
                  detail: error.message,
                }),
              new Set([
                "listChangeRequests",
                "getChangeRequest",
                "createChangeRequest",
                "getRepositoryCloneUrls",
                "createRepository",
                "getDefaultBranch",
                "checkoutChangeRequest",
              ]),
            ),
            pullRequests:
              instance.pullRequests === null
                ? null
                : bindProjectGitHub(
                    instance.pullRequests,
                    github.value,
                    (error) =>
                      new PullRequestProviderError({
                        provider: driver.kind,
                        operation: "projectCredential",
                        reason: "unauthenticated",
                        detail: error.message,
                      }),
                  ),
          },
        };
      }),
    ),
  );
});

export const layer = Layer.effect(SourceControlDrivers, make).pipe(
  Layer.provideMerge(ServerSourceControlHost.layer),
  Layer.provideMerge(SourceControlRateLimit.layer),
);

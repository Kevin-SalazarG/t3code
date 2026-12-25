import { createMemoryHistory } from "@tanstack/react-router";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ServerProvider } from "@t3tools/contracts/server";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { USAGE_CONTRACT_VERSION } from "@t3tools/contracts/usage";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  emitProviderStatuses,
  emitThreadEvent,
  installFakeEnvironment,
  runningRun,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const decodeServerProvider = Schema.decodeSync(ServerProvider);

function provider(instanceId: string, driver: string, displayName: string, usedPercent: number) {
  return decodeServerProvider({
    instanceId,
    driver,
    displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: {
      status: "authenticated",
      ...(driver === "codex" ? { label: "ChatGPT Business Premium Subscription" } : {}),
    },
    checkedAt: "2099-03-18T09:00:00.000Z",
    models: [
      driver === "codex"
        ? { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }
        : {
            slug: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            isCustom: false,
            capabilities: null,
          },
    ],
    usageLimits: {
      checkedAt: "2099-03-18T09:00:00.000Z",
      windows: [{ id: "session", kind: "session", label: "Session", usedPercent }],
    },
  });
}

async function setup(id: string) {
  await using stack = new AsyncDisposableStack();
  const original = threadWithHistory(id, 1);
  const compaction = {
    id: TurnItemId.make(`${id}-compaction`),
    threadId: original.id,
    runId: original.runs[0]?.id ?? null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: original.items.length,
    status: "completed" as const,
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: original.items[0]!.updatedAt,
    type: "compaction" as const,
    driver: ProviderDriverKind.make("codex"),
    beforeTokenCount: 4_000,
    afterTokenCount: 2_000,
  };
  const thread = {
    ...original,
    historyOrigin: "v1_import" as const,
    items: [...original.items, compaction],
  };
  let cost = 52.35;
  const providers = [
    provider("codex", "codex", "Codex", 10),
    provider("claude-one", "claudeAgent", "Claude 1", 20),
    provider("claude-two", "claudeAgent", "Claude 2", 30),
  ];
  stack.use(
    installFakeEnvironment([thread], {
      providers,
      usageSummary: (input) => ({
        contractVersion: USAGE_CONTRACT_VERSION,
        readAt: "2026-03-18T09:00:00.000Z",
        ...input,
        buckets: [
          {
            day: input.sinceDay,
            provider: "codex",
            model: "gpt-5.4",
            totals: {
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
            },
            costUsd: cost,
            cacheSavingsUsd: 0,
            costSource: "modelPriced",
            records: 1,
            unpricedRecords: 0,
            sessions: 1,
          },
        ],
        sources: [],
        pricing: { status: "cached", source: "test", fetchedAt: null, knownModels: 1 },
        scanDurationMs: 0,
      }),
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot owns the application router.
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect
    .element(page.getByText(`Answer 0 for ${thread.id}.`, { exact: false }))
    .toBeVisible();
  if (
    document
      .querySelector('[aria-label="Toggle thread details panel"]')
      ?.getAttribute("aria-pressed") !== "true"
  ) {
    await userEvent.click(page.getByRole("button", { name: "Toggle thread details panel" }));
  }
  return {
    stack: stack.move(),
    thread,
    compaction,
    providers,
    setCost: (value: number) => {
      cost = value;
    },
  };
}

it("updates usage for the selected account without sending a message", async () => {
  const fixture = await setup("usage-switch");
  await using _stack = fixture.stack;
  await expect.element(page.getByRole("heading", { name: "Codex" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "GPT-5.4" }));
  await userEvent.click(
    page.getByRole("toolbar", { name: "Providers" }).getByRole("button", { name: "Claude 1" }),
  );
  await userEvent.click(page.getByRole("option", { name: /Claude Sonnet 4\.6/ }));
  await expect.element(page.getByRole("button", { name: /Claude Sonnet 4\.6/ })).toBeVisible();
  expect(document.querySelector("#thread-details-usage-heading")?.textContent).toBe("Claude 1");
  await expect.element(page.getByLabelText(/^Session: 80% left/)).toBeVisible();
  await expect.element(page.getByLabelText("Context: 2k")).not.toBeInTheDocument();

  await userEvent.click(
    page.getByRole("toolbar", { name: "Providers" }).getByRole("button", { name: "Claude 2" }),
  );
  await userEvent.click(page.getByRole("option", { name: /Claude Sonnet 4\.6/ }));
  await expect.element(page.getByRole("heading", { name: "Claude 2" })).toBeVisible();
  await expect.element(page.getByLabelText("Session: 70% left")).toBeVisible();

  await userEvent.click(
    page.getByRole("toolbar", { name: "Providers" }).getByRole("button", { name: "Codex" }),
  );
  await userEvent.click(page.getByRole("option", { name: /GPT-5\.4/ }));
  await expect.element(page.getByRole("heading", { name: "Codex" })).toBeVisible();
  await expect.element(page.getByLabelText(/^Session: 90% left/)).toBeVisible();
  await expect.element(page.getByLabelText("Context: 2k")).toBeVisible();
});

it("refreshes usage and cost as provider and thread state changes", async () => {
  const fixture = await setup("usage-refresh");
  await using _stack = fixture.stack;
  const { thread, compaction, providers, setCost } = fixture;
  await expect.element(page.getByRole("heading", { name: "Codex" })).toBeVisible();
  await expect.element(page.getByLabelText(/^Session: 90% left/)).toBeVisible();
  await expect.element(page.getByLabelText("Context: 2k")).toBeVisible();
  await expect.element(page.getByLabelText("Today: ≈ $52.35")).toBeVisible();
  await act(() =>
    emitProviderStatuses([provider("codex", "codex", "Codex", 22), ...providers.slice(1)]),
  );
  await expect.element(page.getByLabelText(/^Session: 78% left/)).toBeVisible();
  await act(() =>
    emitThreadEvent(thread.id, {
      type: "turn-item.updated",
      payload: { ...compaction, afterTokenCount: 3_000 },
    }),
  );
  await expect.element(page.getByLabelText("Context: 3k")).toBeVisible();

  {
    using _timers = fakeTimers();
    const run = runningRun(thread.id, "new-run", 2, "new-user");
    await act(() => emitThreadEvent(thread.id, { type: "run.created", payload: run }));
    setCost(55);
    await act(() =>
      emitThreadEvent(thread.id, {
        type: "run.updated",
        payload: { ...run, status: "completed", completedAt: run.startedAt },
      }),
    );
    await act(() => vi.advanceTimersByTimeAsync(1_000));
  }
  await expect.element(page.getByLabelText("Today: ≈ $55.00")).toBeVisible();
});

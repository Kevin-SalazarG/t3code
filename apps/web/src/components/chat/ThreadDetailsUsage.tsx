import { useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
  isOrchestrationV2WorkActive,
} from "@t3tools/contracts";
import { formatUsd, makeWindow } from "@t3tools/shared/usageFormat";
import {
  type LimitPace,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { msg, useGT, useMessages } from "gt-react";
import { AsyncResult } from "effect/reactivity";
import {
  BotIcon,
  CalendarIcon,
  ClockIcon,
  CoinsIcon,
  GaugeIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "../usage/usageProviders";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model?: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly environmentId: EnvironmentId;
  readonly providerThreadId: OrchestrationV2ProviderTurn["providerThreadId"] | null;
  readonly providerTurns: readonly OrchestrationV2ProviderTurn[];
  readonly subagents: readonly OrchestrationV2Subagent[];
  readonly settledRunId: RunId | null;
}

// The server caches Claude's account probe for five minutes, so polling faster only rereads it.
const LIMITS_REFRESH_MS = 60_000;

/** The selected instance's own limits and spend, plus the thread's context and prompt cache use. */
export function ThreadDetailsUsage({
  providerInstanceId,
  model,
  providers,
  sources,
  contextWindow,
  environmentId,
  providerThreadId,
  providerTurns,
  subagents,
  settledRunId,
}: ThreadDetailsUsageInput) {
  const m = useMessages();
  const gt = useGT();
  const cardRef = useRef<HTMLElement | null>(null);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const resolved = resolveThreadDetailsLimits(
    providerInstanceId,
    model ?? null,
    providers,
    sources,
    now,
  );
  const quotas = resolveThreadHttpQuotas(providerInstanceId, sources);
  const limits = resolved?.kind === "instance" ? resolved.limits : undefined;
  const refreshProviders = useStableCallback(
    useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false }),
  );
  const checkedAt = provider?.usageLimits?.checkedAt;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server for the selected account's limits while the card is open
  useEffect(() => {
    if (providerInstanceId === null) return;
    const refreshIfStale = () => {
      const age = checkedAt ? Date.now() - Date.parse(checkedAt) : Number.POSITIVE_INFINITY;
      if (age >= LIMITS_REFRESH_MS) {
        void refreshProviders({ environmentId, input: { instanceId: providerInstanceId } });
      }
    };
    refreshIfStale();
    const timer = window.setInterval(refreshIfStale, LIMITS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [environmentId, providerInstanceId, checkedAt, refreshProviders]);
  const notice = limits ? limitsNotice(limits, m) : null;
  const cacheHit = cacheHitPercent(contextWindow);
  const turnUsage = latestTurnUsages(providerTurns, providerThreadId);
  const growth =
    turnUsage.latest && turnUsage.previous
      ? turnUsage.latest.usedTokens - turnUsage.previous.usedTokens
      : null;
  const cacheExpiresAt = turnUsage.latest?.promptCacheExpiresAt
    ? Date.parse(turnUsage.latest.promptCacheExpiresAt)
    : Number.NaN;
  const cacheLeftMs = cacheExpiresAt > now ? cacheExpiresAt - now : null;
  const activeAgents = subagents.filter((agent) =>
    isOrchestrationV2WorkActive(agent.status),
  ).length;
  const driver = provider?.driver;
  // The cost scan reads local transcripts, so only sessions allowed to read diagnostics ask for it.
  const showCost =
    driver !== undefined &&
    usageKindOf(driver) !== null &&
    readEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  if (!resolved && !contextWindow && quotas.length === 0) return null;
  const kind = driver ? usageKindOf(driver) : null;
  const accountName =
    provider?.displayName ?? (kind ? PROVIDER_PRESENTATION[kind].label : null) ?? gt("Usage");

  return (
    <ThreadDetailsSection
      ref={cardRef}
      headingId="thread-details-usage-heading"
      title={accountName}
      titleTooltip
      actions={
        provider?.auth.label ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  tabIndex={0}
                  className="block max-w-32 truncate text-2xs text-muted-foreground"
                />
              }
            >
              {provider.auth.label}
            </TooltipTrigger>
            <TooltipPopup anchor={cardRef} side="left" align="start" sideOffset={8}>
              {provider.auth.label}
            </TooltipPopup>
          </Tooltip>
        ) : undefined
      }
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {notice && quotas.length === 0 ? (
          <UsageRow
            icon={ClockIcon}
            label={gt("Limits")}
            left={null}
            value={gt("Unavailable")}
            tooltip={<span className="text-foreground">{notice}</span>}
          />
        ) : null}
        {limits && !notice
          ? limits.windows.map((window) => <LimitRow key={window.id} window={window} now={now} />)
          : null}
        {resolved?.kind === "pool"
          ? resolved.windows.map((window) => {
              const next = nextPoolReset(window, now);
              const sources = poolSources(window);
              return (
                <UsageRow
                  key={window.id}
                  icon={CalendarIcon}
                  label={window.label}
                  left={window.remainingPercent}
                  tick={window.paceRemainingPercent}
                  tooltip={
                    <>
                      <span className="text-foreground">
                        {gt("{label}: {left}% left across {count} accounts", {
                          label: window.label,
                          left: window.remainingPercent,
                          count: window.members.length,
                        })}
                      </span>
                      {next ? (
                        <span className="text-muted-foreground">
                          {gt("Resets in {duration}", {
                            duration: formatDuration(next.at - now, m),
                          })}
                        </span>
                      ) : null}
                      {sources.hubs.length ? (
                        <span className="text-muted-foreground">{sources.hubs.join(", ")}</span>
                      ) : null}
                    </>
                  }
                />
              );
            })
          : null}
        {contextWindow ? (
          <ContextRow usage={contextWindow} growth={growth} spaced={limits !== undefined} />
        ) : null}
        {cacheHit !== null ? (
          <UsageRow
            icon={ZapIcon}
            label={gt("Cache")}
            left={cacheHit}
            muted
            toneless
            tooltip={
              <>
                <span className="text-foreground">
                  {gt("{percent}% of input tokens were read from the prompt cache", {
                    percent: cacheHit,
                  })}
                </span>
                {cacheLeftMs !== null ? (
                  <span className="text-muted-foreground">
                    {gt("Cache expires in {duration}", {
                      duration: formatDuration(cacheLeftMs, m),
                    })}
                  </span>
                ) : null}
                {turnUsage.latest?.outputTokens !== undefined ? (
                  <span className="text-muted-foreground">
                    {gt("Last turn: {output} output tokens", {
                      output: formatContextWindowTokens(turnUsage.latest.outputTokens),
                    })}
                    {turnUsage.latest.reasoningOutputTokens
                      ? gt(", {reasoning} reasoning tokens", {
                          reasoning: formatContextWindowTokens(
                            turnUsage.latest.reasoningOutputTokens,
                          ),
                        })
                      : null}
                  </span>
                ) : null}
              </>
            }
          />
        ) : null}
        {showCost && provider ? (
          <TodayCostRow
            environmentId={environmentId}
            provider={provider}
            providers={providers}
            settledRunId={settledRunId}
          />
        ) : null}
        {activeAgents > 0 ? (
          <UsageRow
            icon={BotIcon}
            label={gt("Agents")}
            left={null}
            value={gt("{count} running", { count: activeAgents })}
            tooltip={
              <span className="text-foreground">
                {gt("{count} subagents working in this thread", { count: activeAgents })}
              </span>
            }
          />
        ) : null}
        {quotas.map(({ key, accountLabel, window }) => (
          <LimitRow key={key} window={window} now={now} accountLabel={accountLabel} />
        ))}
      </div>
    </ThreadDetailsSection>
  );
}

function usageKindOf(driver: ProviderDriverKind) {
  return PROVIDER_ORDER.find((kind) => PROVIDER_PRESENTATION[kind].driverKind === driver) ?? null;
}

/** The two newest reports on the active provider thread, so growth never spans a provider switch. */
function latestTurnUsages(
  turns: readonly OrchestrationV2ProviderTurn[],
  providerThreadId: OrchestrationV2ProviderTurn["providerThreadId"] | null,
) {
  let latest: NonNullable<OrchestrationV2ProviderTurn["tokenUsage"]> | null = null;
  let previous: NonNullable<OrchestrationV2ProviderTurn["tokenUsage"]> | null = null;
  for (const turn of turns) {
    const usage = turn.tokenUsage;
    if (usage === undefined || turn.providerThreadId !== providerThreadId) continue;
    if (latest === null || Date.parse(usage.updatedAt) >= Date.parse(latest.updatedAt)) {
      previous = latest;
      latest = usage;
    } else if (previous === null || Date.parse(usage.updatedAt) >= Date.parse(previous.updatedAt)) {
      previous = usage;
    }
  }
  return { latest, previous };
}

function isWithinHome(path: string | undefined, home: string | undefined) {
  return path !== undefined && home !== undefined && (path === home || path.startsWith(`${home}/`));
}

/**
 * Today's estimated spend for this instance, from the same transcript scan as Settings → Usage.
 * Buckets carry the transcript directory, so each login's home separates its spend.
 */
function TodayCostRow({
  environmentId,
  provider,
  providers,
  settledRunId,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
  readonly providers: readonly ServerProvider[];
  readonly settledRunId: RunId | null;
}) {
  const gt = useGT();
  const input = makeWindow(1);
  const result = useAtomValue(serverEnvironment.usageSummary({ environmentId, input }));
  const refreshSummary = useStableCallback(() => {
    appAtomRegistry.refresh(
      serverEnvironment.usageSummary({ environmentId, input: makeWindow(1) }),
    );
  });
  const version = JSON.stringify([provider.instanceId, settledRunId]);
  const previousVersion = useRef(version);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rescans transcripts once a turn settles; mid-turn token reports would rescan every few seconds
  useEffect(() => {
    if (previousVersion.current === version) return;
    previousVersion.current = version;
    const timer = window.setTimeout(refreshSummary, 1_000);
    return () => window.clearTimeout(timer);
  }, [refreshSummary, version]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes transcript usage from other threads while the card is visible
  useEffect(() => {
    const timer = window.setInterval(refreshSummary, 60_000);
    return () => window.clearInterval(timer);
  }, [refreshSummary]);
  const summary = AsyncResult.getOrElse(result, () => null);
  const kind = usageKindOf(provider.driver);
  if (summary === null || kind === null) return null;
  const home = provider.runtimePaths?.homePath;
  const otherHomes = providers
    .filter((other) => other.driver === provider.driver && other.instanceId !== provider.instanceId)
    .flatMap((other) => (other.runtimePaths ? [other.runtimePaths.homePath] : []));
  const buckets = summary.buckets.filter(
    (bucket) =>
      bucket.provider === kind &&
      (home !== undefined
        ? isWithinHome(bucket.sourcePath, home)
        : !otherHomes.some((other) => isWithinHome(bucket.sourcePath, other))),
  );
  if (buckets.length === 0) return null;
  const cost = buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0);
  const unpriced = buckets.some((bucket) => bucket.costSource === "unpriced");
  return (
    <UsageRow
      icon={CoinsIcon}
      label={gt("Today")}
      left={null}
      className="mt-2"
      value={`≈ ${formatUsd(cost)}`}
      tooltip={
        <>
          <span className="text-foreground">
            {gt("{provider} today: ≈ {cost}", {
              provider: provider.displayName ?? PROVIDER_PRESENTATION[kind].label,
              cost: formatUsd(cost),
            })}
          </span>
          <span className="text-muted-foreground">
            {unpriced
              ? gt("Estimated from local transcripts; some models have no price")
              : gt("Estimated from local transcripts")}
          </span>
        </>
      }
    />
  );
}

function cacheHitPercent(usage: ContextWindowSnapshot | null): number | null {
  const input = usage?.lastInputTokens ?? usage?.inputTokens ?? null;
  const cached = usage?.lastCachedInputTokens ?? usage?.cachedInputTokens ?? null;
  if (input === null || cached === null || input <= 0) return null;
  return Math.round(Math.min(100, (cached / input) * 100));
}

function LimitRow({
  window,
  now,
  accountLabel,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
  readonly accountLabel?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return (
    <UsageRow
      icon={window.kind === "session" ? ClockIcon : CalendarIcon}
      label={window.label}
      left={left}
      warn={pace === "ahead"}
      tick={timeLeft}
      tooltip={
        <>
          <span className="text-foreground">
            {gt("{label}: {left}% left", { label: window.label, left })}
          </span>
          {accountLabel ? <span className="text-muted-foreground">{accountLabel}</span> : null}
          {pace && timeLeft !== null ? (
            <span className="text-muted-foreground">
              {m(PACE_LABEL[pace])} · {gt("{timeLeft}% of the window left", { timeLeft })}
            </span>
          ) : null}
          {window.resetsAt && resetsAt > now ? (
            <span className="text-muted-foreground">
              {gt("Resets in {duration} · {time}", {
                duration: formatDuration(resetsAt - now, m),
                time: formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m),
              })}
            </span>
          ) : null}
        </>
      }
    />
  );
}

export function ThreadDetailsContext({ usage }: { readonly usage: ContextWindowSnapshot }) {
  const gt = useGT();
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt("Context window")}
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <ContextRow usage={usage} growth={null} spaced={false} />
      </div>
    </ThreadDetailsSection>
  );
}

function ContextRow({
  usage,
  growth,
  spaced,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly growth: number | null;
  readonly spaced: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const maxTokens = usage.maxTokens ?? null;
  const left =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(100 - Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const used = formatContextWindowTokens(usage.usedTokens);
  return (
    <UsageRow
      icon={GaugeIcon}
      label={gt("Context", { $context: "context window row label" })}
      left={left}
      muted
      className={cn(spaced && "mt-2")}
      tooltip={
        <>
          {left !== null ? (
            <span className="text-foreground">{gt("Context: {left}% left", { left })}</span>
          ) : null}
          <span className={left !== null ? "text-muted-foreground" : "text-foreground"}>
            {maxTokens !== null
              ? gt("{used} of {max} tokens used", {
                  used,
                  max: formatContextWindowTokens(maxTokens),
                })
              : gt("{used} tokens used", { used })}
          </span>
          {usage.autoCompactThreshold != null && usage.autoCompactThreshold > 0 ? (
            <span className="text-muted-foreground">
              {formatContextWindowCompactionMessage(usage.autoCompactThreshold, m)}
            </span>
          ) : null}
          {growth !== null && growth !== 0 ? (
            <span className="text-muted-foreground">
              {growth > 0
                ? gt("Grew {tokens} since the previous turn", {
                    tokens: formatContextWindowTokens(Math.abs(growth)),
                  })
                : gt("Shrank {tokens} since the previous turn", {
                    tokens: formatContextWindowTokens(Math.abs(growth)),
                  })}
            </span>
          ) : null}
        </>
      }
      value={left === null ? used : undefined}
    />
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. */
function UsageRow({
  icon: Icon,
  label,
  left,
  tooltip,
  value,
  muted = false,
  toneless = false,
  warn = false,
  tick = null,
  className,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly left: number | null;
  readonly tooltip: ReactNode;
  /** Replaces the percentage when there is none. */
  readonly value?: string | undefined;
  readonly muted?: boolean;
  /** For rows where a short bar is not a shortage, such as cache hits. */
  readonly toneless?: boolean;
  /** Warns before the threshold, such as a window being spent faster than it resets. */
  readonly warn?: boolean;
  readonly tick?: number | null;
  readonly className?: string | undefined;
}) {
  const tone =
    left === null || toneless ? null : left <= 10 ? "error" : left <= 30 || warn ? "warning" : null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            aria-label={`${label}: ${value ?? `${left}% left`}`}
            className={cn(
              "col-span-3 grid h-6 cursor-default grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
              className,
            )}
          />
        }
      >
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <Icon className="size-3.5 shrink-0" aria-hidden />
          <span className="max-w-28 truncate">{label}</span>
        </span>
        {left !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
            {left > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${left}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium tabular-nums",
            left === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : left === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value ?? `${left}%`}
        </span>
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">{tooltip}</div>
      </TooltipPopup>
    </Tooltip>
  );
}

import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { providerClients } from "../settings/providerDriverMeta";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { AccountChip, accountInitials } from "../usage/UsageLimitsPooled";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_CHEVRON_CLASS } from "./threadDetailsPanelStyles";
import { useAtomValue } from "@effect/atom-react";
import { AuthDiagnosticsReadScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, type RunId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  isOrchestrationV2WorkActive,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { type ServerProvider } from "@t3tools/contracts/server";
import {
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import { formatUsd, makeWindow } from "@t3tools/shared/usageFormat";
import {
  type LimitPace,
  type LimitPoolMember,
  type LimitPoolWindow,
  usageLimitDisplayPercent,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { AsyncResult } from "effect/reactivity";
import {
  BotIcon,
  ChevronDownIcon,
  TrendingUpIcon,
  ClockIcon,
  CoinsIcon,
  GaugeIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";

import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "../usage/usageProviders";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

const LegacyCollapsedLimitGroups = Schema.Array(Schema.String);
const isLegacyCollapsed = Schema.is(LegacyCollapsedLimitGroups);
const CollapsedLimitGroups = Schema.Union([
  LegacyCollapsedLimitGroups,
  Schema.Record(Schema.String, Schema.Boolean),
]);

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
  readonly showContextRow?: boolean;
  readonly environmentId: EnvironmentId;
  readonly providerThreadId: OrchestrationV2ProviderTurn["providerThreadId"] | null;
  readonly providerTurns: readonly OrchestrationV2ProviderTurn[];
  readonly subagents: readonly OrchestrationV2Subagent[];
  readonly settledRunId: RunId | null;
}

// The server caches Claude's account probe for five minutes, so polling faster only rereads it.
const LIMITS_REFRESH_MS = 60_000;
export type UsageTone = "error" | "warning" | null;

/** The selected instance's own limits and spend, plus the thread's context and prompt cache use. */
function limitTone(left: number, ahead: boolean): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20 || ahead) return "warning";
  return null;
}

function openUsageLimits() {
  saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
}

export function ThreadDetailsUsage({
  environmentId,
  providerInstanceId,
  model,
  providers,
  sources,
  contextWindow,
  showContextRow = true,
  providerThreadId,
  providerTurns,
  subagents,
  settledRunId,
}: ThreadDetailsUsageInput) {
  const m = useMessages();
  const gt = useGT();
  const formattingLocale = useFormattingLocale();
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
  const needsUsageAccess = limits?.needsUsageAccess === true;
  const notice = limits ? limitsNotice(limits, m) : null;
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const limitsRef = useRef<HTMLDivElement>(null);
  const windows =
    resolved?.kind === "pool"
      ? resolved.windows
      : notice || needsUsageAccess
        ? []
        : (limits?.windows ?? []);
  const rows = [
    ...windows.map((window) => ({
      key: `${window.kind}:${window.id}`,
      window,
      accountLabel: undefined,
      driver: "members" in window ? window.members[0]?.account.driver : provider?.driver,
    })),
    ...quotas.map((quota) => ({ ...quota, driver: provider?.driver })),
  ];
  const groups = Object.entries(
    Arr.groupBy(rows, ({ driver, accountLabel }) => JSON.stringify([driver, accountLabel])),
  ).map(([key, group]) => {
    const limits = group.map(({ key, window }) => ({
      key,
      reading: limitReading(window, now, showUsed),
    }));
    // Only native Claude windows use seven_day to distinguish the general allowance.
    const { driver, accountLabel } = group[0];
    const weeklyLimits = limits.filter(
      ({ reading }) =>
        reading.window.kind === "weekly" &&
        (accountLabel !== undefined ||
          driver !== "claudeAgent" ||
          reading.window.id === "seven_day"),
    );
    return { key, group, limits, weeklyLimits };
  });
  const [saved, setCollapsed] = useLocalStorage(
    `t3code:thread-details:collapsed-limits:${JSON.stringify([environmentId, providerInstanceId])}`,
    {},
    CollapsedLimitGroups,
  );
  function collapsedGroups(value: typeof saved) {
    if (!isLegacyCollapsed(value)) return value;
    // The old array implicitly marked every other visible group as open.
    return Object.fromEntries([
      ...groups.map(({ key }) => [key, false] as const),
      ...value.map((key) => [key, true] as const),
    ]);
  }
  const collapsed = collapsedGroups(saved);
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
    !needsUsageAccess &&
    driver !== undefined &&
    usageKindOf(driver) !== null &&
    readEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  if (!resolved && !contextWindow && quotas.length === 0) return null;
  const kind = driver ? usageKindOf(driver) : null;
  const accountName =
    provider?.displayName ?? (kind ? PROVIDER_PRESENTATION[kind].label : null) ?? gt`Usage`;

  return (
    <ThreadDetailsSection
      ref={cardRef}
      headingId="thread-details-usage-heading"
      title={accountName}
      titleTooltip
      data-thread-details-compact-rows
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
      <div ref={limitsRef} className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {needsUsageAccess && providerInstanceId !== null ? (
          <UsageAccessRow
            environmentId={environmentId}
            instanceId={providerInstanceId}
            providers={providers}
          />
        ) : notice && quotas.length === 0 ? (
          <UsageRow
            icon={ClockIcon}
            label={gt`Limits`}
            fill={null}
            value={gt`Unavailable`}
            description={[notice]}
            tooltip={<span className="text-foreground">{notice}</span>}
          />
        ) : null}
        {groups.map(({ key, group, limits, weeklyLimits }) => {
          const { driver, accountLabel, window: first } = group[0];
          const pool = "members" in first ? first : null;
          const label =
            (driver === provider?.driver && !pool && provider?.displayName?.trim()) ||
            (driver ? (providerClients.get(driver)?.label ?? driver) : gt`Usage limits`);
          const count = pool?.columns.length ?? 1;
          const [weekly] = weeklyLimits;
          const summary = weekly ? [weekly] : limits.length > 3 ? limits.slice(0, 2) : limits;
          const overflow = (weekly ? weeklyLimits : limits).length - summary.length;
          return (
            <Collapsible
              key={key}
              open={!(collapsed[key] ?? Boolean(weekly))}
              onOpenChange={(open) =>
                setCollapsed((current) => ({ ...collapsedGroups(current), [key]: !open }))
              }
              className="col-span-3 min-w-0"
            >
              <CollapsibleTrigger render={<ThreadDetailsControl />} className="group/limits">
                {driver ? (
                  <ProviderInstanceIcon
                    driverKind={driver}
                    displayName={label}
                    iconClassName="size-4"
                  />
                ) : null}
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className="truncate">{label}</span>
                  {weekly ? (
                    <span className="truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:hidden">
                      {weekly.reading.window.label}
                    </span>
                  ) : null}
                  {accountLabel ? (
                    <span className="truncate text-xs font-normal text-muted-foreground">
                      {accountLabel}
                    </span>
                  ) : count > 1 ? (
                    <span className="hidden truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:inline">
                      {m(
                        msg`${plural(
                          { count },
                          {
                            one: part`${{ count }} account`,
                            other: part`${{ count }} accounts`,
                          },
                        )}`,
                      )}
                    </span>
                  ) : null}
                </span>
                <span className="ms-auto flex shrink-0 items-center gap-2">
                  <span
                    className={cn(
                      "flex items-center text-xs tabular-nums group-aria-expanded/limits:hidden",
                      weekly ? "gap-1.5" : "gap-3",
                    )}
                  >
                    {summary.map(({ key, reading: { window, displayed, tone } }) => (
                      <span key={key} className={limitValueColor(tone)}>
                        {!weekly && <span className="sr-only">{window.label} </span>}
                        {displayed}%
                      </span>
                    ))}
                    {overflow > 0 ? (
                      <span className="text-muted-foreground">+{overflow}</span>
                    ) : null}
                  </span>
                  <span className="sr-only group-aria-expanded/limits:hidden">
                    {showUsed
                      ? gt({ context: "consumed usage" })`Used`
                      : gt({ context: "remaining usage" })`Left`}
                  </span>
                  <ChevronDownIcon
                    aria-hidden
                    className={cn(
                      THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                      "-rotate-90 transition-transform group-aria-expanded/limits:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/limits:rotate-90",
                    )}
                  />
                </span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="mx-px flex flex-wrap gap-x-3 gap-y-1 px-2.5 pt-0.5">
                  {limits.flatMap(({ key, reading }) => {
                    const { weeklyMembers } = reading;
                    const props = { anchor: limitsRef, now, showUsed, accountLabel };
                    if (!weeklyMembers) {
                      return <LimitRow key={key} {...props} reading={reading} />;
                    }
                    return weeklyMembers.map((member) => (
                      <LimitRow
                        key={JSON.stringify([key, member.account.key])}
                        {...props}
                        member={member}
                        reading={limitReading(member.window, now, showUsed)}
                      />
                    ));
                  })}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          );
        })}
        {showContextRow && contextWindow ? (
          <ContextRow usage={contextWindow} growth={growth} spaced={limits !== undefined} />
        ) : null}
        {cacheHit !== null ? (
          <UsageRow
            icon={ZapIcon}
            label={gt`Cache`}
            fill={cacheHit}
            muted
            toneless
            tooltip={
              <>
                <span className="text-foreground">
                  {gt`${{ percent: cacheHit }}% of input tokens were read from the prompt cache`}
                </span>
                {cacheLeftMs !== null ? (
                  <span className="text-muted-foreground">
                    {gt`Cache expires in ${{ duration: formatDuration(cacheLeftMs, m) }}`}
                  </span>
                ) : null}
                {turnUsage.latest?.outputTokens !== undefined ? (
                  <span className="text-muted-foreground">
                    {gt`Last turn: ${{ output: formatContextWindowTokens(turnUsage.latest.outputTokens, formattingLocale) }} output tokens`}
                    {turnUsage.latest.reasoningOutputTokens
                      ? gt`, ${{
                          reasoning: formatContextWindowTokens(
                            turnUsage.latest.reasoningOutputTokens,
                            formattingLocale,
                          ),
                        }} reasoning tokens`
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
            label={gt`Agents`}
            fill={null}
            value={gt`${{ count: activeAgents }} running`}
            tooltip={
              <span className="text-foreground">
                {gt`${{ count: activeAgents }} subagents working in this thread`}
              </span>
            }
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

function usageKindOf(driver: ProviderDriverKind) {
  return PROVIDER_ORDER.find((kind) => PROVIDER_PRESENTATION[kind].driverKind === driver) ?? null;
}

/** Limits that need T3 to read the agent's sign-in, which the user has not allowed yet. */
function UsageAccessRow({
  environmentId,
  instanceId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider === undefined) return null;
  return (
    <>
      <div className="col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5">
        <span className="text-muted-foreground">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        <span className="col-span-2 text-end">
          {canAnswer ? (
            <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
              {gt({ context: "allow reading an agent's usage limits" })`Set up`}
            </Button>
          ) : (
            <span className="text-muted-foreground">{gt`Unavailable`}</span>
          )}
        </span>
      </div>
      {open ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId,
              driver: provider.driver,
            },
          ]}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  );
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
      label={gt`Today`}
      fill={null}
      className="mt-2"
      value={`≈ ${formatUsd(cost)}`}
      tooltip={
        <>
          <span className="text-foreground">
            {gt`${{ provider: provider.displayName ?? PROVIDER_PRESENTATION[kind].label }} today: ≈ ${{ cost: formatUsd(cost) }}`}
          </span>
          <span className="text-muted-foreground">
            {unpriced
              ? gt`Estimated from local transcripts; some models have no price`
              : gt`Estimated from local transcripts`}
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

function limitReading(
  window: ServerProviderUsageWindow | LimitPoolWindow,
  now: number,
  showUsed: boolean,
) {
  const pool = "members" in window ? window : null;
  const weeklyMembers =
    pool?.kind === "weekly" && pool.columns.length > 1
      ? pool.columns.filter((column) => column.window !== null)
      : null;
  let left = pool ? pool.remainingPercent : remainingPercent(window);
  if (weeklyMembers) {
    // The Usage page weights some plans by capacity. Here each reporting account counts once.
    const used = weeklyMembers.reduce((sum, member) => sum + member.window.usedPercent, 0);
    left = Math.round(100 - used / weeklyMembers.length);
  }
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = pool ? pool.pace : paceOf(window, now);
  const timeLeft = pool ? pool.paceRemainingPercent : paceRemainingPercent(window, now);
  const next = pool && nextPoolReset(pool, now);
  // A pooled limit can be ahead on average but refill before it runs out.
  const untilReset = pool ? next && paceRemainingPercent(next.member.window, now) : timeLeft;
  const ahead =
    pace === "ahead" && left > 0 && untilReset !== null && left < untilReset && untilReset < 100;
  const tone = limitTone(left, ahead);
  return { window, pool, weeklyMembers, left, displayed, pace, timeLeft, next, ahead, tone };
}

function limitValueColor(tone: UsageTone) {
  return tone === "error"
    ? "text-error-foreground"
    : tone === "warning"
      ? "text-warning-foreground"
      : "text-foreground";
}

function LimitRow({
  anchor,
  reading,
  member,
  now,
  accountLabel,
  showUsed,
}: {
  readonly anchor: RefObject<HTMLDivElement | null>;
  readonly reading: ReturnType<typeof limitReading>;
  readonly member?: LimitPoolMember;
  readonly now: number;
  readonly accountLabel: string | undefined;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { window, pool, left, displayed, pace, timeLeft, next, ahead, tone } = reading;
  const accounts = pool?.members.length ?? 1;
  const from = member ? poolSources({ members: [member] }) : pool && poolSources(pool);
  const name = member?.account.displayName ?? member?.account.email;
  const chip = name?.includes("@") ? name : null;
  const identity = chip ? gt`Account ${{ initials: accountInitials(chip) }}` : name;
  const sourceLabels = from
    ? [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])]
    : [];
  const tick = timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);
  const resetsAt = "members" in window ? next?.member.window.resetsAt : window.resetsAt;
  const resetAt = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const reset =
    resetsAt && resetAt > now
      ? {
          duration: formatDuration(resetAt - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  const timing = [
    pace && timeLeft !== null
      ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
      : null,
    reset
      ? accounts > 1 && next
        ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
        : gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
      : null,
    sourceLabels.length > 0 ? gt`From ${{ sources: sourceLabels.join(", ") }}` : null,
  ].filter((detail) => detail !== null);
  const account = identity || accountLabel;
  const details = account ? [account, ...timing] : timing;
  const title = showUsed
    ? accounts > 1
      ? gt`${{ label: window.label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`
      : gt`${{ label: window.label }}: ${{ used: displayed }}% used`
    : accounts > 1
      ? gt`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`
      : gt`${{ label: window.label }}: ${{ left }}% left`;
  const ariaValue = showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`;
  const wide = member !== undefined || window.label.length > 9 || window.label.includes("·");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            onClick={openUsageLimits}
            // A description is only read on focus, so NVDA browse mode would skip these details.
            aria-label={[
              accounts > 1 ? title : gt`${{ label: window.label }}: ${{ value: ariaValue }}`,
              ...timing,
              ...(account ? [account] : []),
            ].join(". ")}
            className={cn(
              "relative isolate flex min-h-8 min-w-[min(7rem,100%)] grow items-center justify-between gap-1 rounded-md px-2 py-1 text-foreground/80 outline-none hover:text-foreground hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-black/[0.06] data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:active:bg-white/[0.12] dark:data-popup-open:bg-white/[0.08]",
              wide ? "basis-full" : "basis-[45%]",
            )}
          />
        }
      >
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit] bg-foreground/[0.035] dark:bg-foreground/[0.055]"
        >
          <span
            className={cn(
              "absolute inset-y-0 start-0",
              tone === "error"
                ? "bg-error/15"
                : tone === "warning"
                  ? "bg-warning/15"
                  : "bg-foreground/10",
            )}
            style={{ width: `${displayed}%` }}
          />
          {tick !== null ? (
            <span
              className="absolute inset-y-0 w-px border-y-5 border-foreground/50"
              style={{ insetInlineStart: `clamp(3px, ${tick}%, calc(100% - 4px))` }}
            />
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 wrap-anywhere">
          {window.label}
          {chip ? (
            <AccountChip email={chip} />
          ) : name ? (
            <span className="truncate text-muted-foreground">{name}</span>
          ) : null}
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5 font-medium tabular-nums",
            limitValueColor(tone),
            tone && "light:brightness-85",
          )}
        >
          {ahead ? <TrendingUpIcon className="size-3" aria-hidden /> : null}
          {displayed}%
        </span>
      </TooltipTrigger>
      <TooltipPopup anchor={anchor} side="left" sideOffset={16} describesTrigger={false}>
        <div className="flex flex-col gap-0.5 text-muted-foreground">
          <span className="text-foreground">{title}</span>
          {details.map((detail) => (
            <span key={detail}>{detail}</span>
          ))}
          <span>{gt`Open usage`}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page. */
export function ThreadDetailsContext({ usage }: { readonly usage: ContextWindowSnapshot }) {
  const gt = useGT();
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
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
  const formattingLocale = useFormattingLocale();
  const used = formatContextWindowTokens(usage.usedTokens, formattingLocale);
  return (
    <UsageRow
      icon={GaugeIcon}
      label={gt({ context: "context window row label" })`Context`}
      fill={left}
      muted
      className={cn(spaced && "mt-2")}
      tooltip={
        <>
          {left !== null ? (
            <span className="text-foreground">{gt`Context: ${{ left }}% left`}</span>
          ) : null}
          <span className={left !== null ? "text-muted-foreground" : "text-foreground"}>
            {maxTokens !== null
              ? gt`${{ used }} of ${{ max: formatContextWindowTokens(maxTokens, formattingLocale) }} tokens used`
              : gt`${{ used }} tokens used`}
          </span>
          {usage.autoCompactThreshold != null && usage.autoCompactThreshold > 0 ? (
            <span className="text-muted-foreground">
              {formatContextWindowCompactionMessage(usage.autoCompactThreshold, m)}
            </span>
          ) : null}
          {growth !== null && growth !== 0 ? (
            <span className="text-muted-foreground">
              {growth > 0
                ? gt`Grew ${{ tokens: formatContextWindowTokens(Math.abs(growth), formattingLocale) }} since the previous turn`
                : gt`Shrank ${{ tokens: formatContextWindowTokens(Math.abs(growth), formattingLocale) }} since the previous turn`}
            </span>
          ) : null}
        </>
      }
      value={left === null ? used : undefined}
    />
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. */
export function UsageRow({
  icon: Icon,
  label,
  fill: left,
  ariaValue,
  description = [],
  tooltip,
  value,
  muted = false,
  toneless = false,
  warn = false,
  tick = null,
  className,
  tone: toneOverride,
  opensUsage = false,
}: {
  readonly icon?: LucideIcon;
  readonly label: string;
  readonly fill: number | null;
  readonly tone?: UsageTone;
  readonly ariaValue?: string;
  readonly description?: readonly string[];
  readonly opensUsage?: boolean;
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
  const gt = useGT();
  const tone =
    toneOverride === undefined
      ? left === null || toneless
        ? null
        : left <= 10
          ? "error"
          : left <= 30 || warn
            ? "warning"
            : null
      : toneOverride;
  const descriptionId = useId();
  const rowProps = {
    "aria-label": gt`${{ label }}: ${{ value: ariaValue ?? value ?? gt`${{ left: left ?? 0 }}% left` }}`,
    "aria-describedby": description.length > 0 ? descriptionId : undefined,
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      opensUsage ? "group cursor-pointer" : "cursor-default",
      className,
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opensUsage ? <Link to="/usage" {...rowProps} /> : <div tabIndex={0} {...rowProps} />
        }
      >
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground group-hover:text-foreground">
          {Icon ? <Icon className="size-3.5 shrink-0" aria-hidden /> : null}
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
        {description.length > 0 ? (
          <span id={descriptionId} hidden>
            {description.join(". ")}
          </span>
        ) : null}
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt`Open usage`}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

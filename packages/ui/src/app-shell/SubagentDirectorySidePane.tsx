import { memo, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { ZCodeSessionEndedSubagent } from "@zcode/shared";
import type { RunningSubagentSummary } from "@zcode/shared/zcode-protocol-v4";
import {
  BanIcon,
  BotIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  LoaderCircleIcon,
  NetworkIcon,
  PauseCircleIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useSessionSubagents } from "@/hooks/useSessionSubagents.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type {
  OpenScopedSubagentSideTabRequest,
  SubagentDirectorySidePaneTab,
} from "@/lib/workspaceSidePane.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { V4PaneConversationProvider, useV4Conversation } from "@/v4/V4ConversationContext.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";

type DirectoryItem = RunningSubagentSummary | ZCodeSessionEndedSubagent;
type DirectoryStatus = DirectoryItem["status"];
type EndedStatus = ZCodeSessionEndedSubagent["status"];

const EMPTY_RUNNING: readonly RunningSubagentSummary[] = [];
const ENDED_GROUP_ORDER: readonly EndedStatus[] = ["success", "failed", "cancelled", "lost"];

const STATUS_TONE: Record<DirectoryStatus, { accent: string; rail: string }> = {
  running: { accent: "text-warning", rail: "bg-warning" },
  waiting: { accent: "text-warning", rail: "bg-warning" },
  blocked: { accent: "text-warning", rail: "bg-warning" },
  success: { accent: "text-success", rail: "bg-success" },
  failed: { accent: "text-destructive", rail: "bg-destructive" },
  cancelled: { accent: "text-foreground-subtlest", rail: "bg-foreground-subtlest" },
  lost: { accent: "text-foreground-subtlest", rail: "bg-foreground-subtlest" },
};

export function buildSubagentDirectoryOpenRequest(
  tab: SubagentDirectorySidePaneTab,
  item: DirectoryItem,
): OpenScopedSubagentSideTabRequest {
  return {
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    rootSessionId: tab.rootSessionId,
    parentSessionId: tab.parentSessionId,
    childSessionId: item.childSessionId,
    subagentType: item.subagentType,
    title: item.title,
  };
}

function StatusIcon({
  status,
  className = "size-4",
}: {
  status: DirectoryStatus;
  className?: string;
}) {
  switch (status) {
    case "running":
      return <LoaderCircleIcon aria-hidden className={cn(className, "shrink-0 animate-spin")} />;
    case "waiting":
    case "blocked":
      return <PauseCircleIcon aria-hidden className={cn(className, "shrink-0")} />;
    case "success":
      return <CheckCircle2Icon aria-hidden className={cn(className, "shrink-0")} />;
    case "failed":
      return <CircleAlertIcon aria-hidden className={cn(className, "shrink-0")} />;
    case "cancelled":
      return <BanIcon aria-hidden className={cn(className, "shrink-0")} />;
    case "lost":
      return <CircleDashedIcon aria-hidden className={cn(className, "shrink-0")} />;
  }
}

function agentInitial(title: string): string | null {
  const first = Array.from(title.trim())[0];
  return first ? first.toUpperCase() : null;
}

interface Acceptance {
  status: "unknown" | "verified" | "rejected";
  passedCriteria: number;
  totalCriteria: number;
}

function readAcceptance(item: DirectoryItem): Acceptance | undefined {
  // Причина: каноническое имя — hostAcceptance; prismAcceptance читаем только
  // у старых Host/кэшированных проекций, чтобы не терять статус после обновления.
  return (("hostAcceptance" in item ? item.hostAcceptance : undefined) ??
    ("prismAcceptance" in item ? item.prismAcceptance : undefined)) as Acceptance | undefined;
}

function groupEndedSubagents(
  items: readonly ZCodeSessionEndedSubagent[],
): Array<{ status: EndedStatus; items: ZCodeSessionEndedSubagent[] }> {
  const groups = new Map<EndedStatus, ZCodeSessionEndedSubagent[]>();
  for (const item of items) {
    const group = groups.get(item.status);
    if (group) {
      group.push(item);
    } else {
      groups.set(item.status, [item]);
    }
  }
  const known = ENDED_GROUP_ORDER.flatMap((status) => {
    const groupItems = groups.get(status);
    return groupItems ? [{ status, items: groupItems }] : [];
  });
  // 未知状态不能静默丢失：总数仍包含它们，分组里也必须出现。
  const unknown = [...groups.entries()]
    .filter(([status]) => !ENDED_GROUP_ORDER.includes(status))
    .map(([status, groupItems]) => ({ status, items: groupItems }));
  return [...known, ...unknown];
}

interface DirectoryTreeMeta {
  depth: number;
  order: number;
  parentTitle?: string;
}

function buildDirectoryTreeMeta(items: readonly DirectoryItem[]): Map<string, DirectoryTreeMeta> {
  const byId = new Map(items.map((item) => [item.childSessionId, item]));
  const childrenByParent = new Map<string | undefined, DirectoryItem[]>();
  for (const item of items) {
    const parentId =
      item.parentChildSessionId && byId.has(item.parentChildSessionId)
        ? item.parentChildSessionId
        : undefined;
    const children = childrenByParent.get(parentId) ?? [];
    children.push(item);
    childrenByParent.set(parentId, children);
  }
  const meta = new Map<string, DirectoryTreeMeta>();
  let order = 0;
  const visit = (parentId: string | undefined, depth: number, parentTitle?: string) => {
    const children = [...(childrenByParent.get(parentId) ?? [])].sort(
      (left, right) =>
        (left.startedAt ?? 0) - (right.startedAt ?? 0) ||
        left.childSessionId.localeCompare(right.childSessionId),
    );
    for (const child of children) {
      if (meta.has(child.childSessionId)) continue;
      meta.set(child.childSessionId, {
        depth,
        order: order++,
        ...(parentTitle ? { parentTitle } : {}),
      });
      visit(child.childSessionId, depth + 1, child.title);
    }
  };
  visit(undefined, 0);
  // Осиротевшие элементы (родитель вне текущей страницы) не должны исчезнуть.
  for (const item of items) {
    if (meta.has(item.childSessionId)) continue;
    meta.set(item.childSessionId, { depth: 0, order: order++ });
    visit(item.childSessionId, 1, item.title);
  }
  return meta;
}

function formatTokenCount(locale: string, value: number): string {
  return new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

function DirectoryEmptyBlock({ icon, text }: { icon: ReactNode; text: string }) {
  return (
    <div className="flex items-start gap-2.5 rounded-xl border border-border bg-surface px-3 py-3">
      <span
        aria-hidden
        className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-card text-foreground-subtlest"
      >
        {icon}
      </span>
      <p className="min-w-0 text-ui-sm text-foreground-subtle">{text}</p>
    </div>
  );
}

function DirectoryLoadingBlock({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-2 rounded-xl border border-border bg-surface px-3 py-3 text-ui-sm text-foreground-subtle">
      <LoaderCircleIcon aria-hidden className="size-4 shrink-0 animate-spin" />
      <span className="min-w-0">{text}</span>
    </div>
  );
}

const DirectoryRow = memo(function DirectoryRow({
  item,
  onOpen,
  variant,
  depth,
  parentTitle,
}: {
  item: DirectoryItem;
  onOpen: (item: DirectoryItem) => void;
  variant: "running" | "ended";
  depth: number;
  parentTitle?: string;
}) {
  const { intl, locale } = useZCodeIntl();
  const timestamp = "endedAt" in item ? item.endedAt : item.startedAt;
  const tone = STATUS_TONE[item.status];
  const initial = agentInitial(item.title);
  const acceptance = variant === "ended" ? readAcceptance(item) : undefined;
  const usage = item.subtreeUsage ?? item.usage;
  const usageIsSubtree = Boolean(item.subtreeUsage);
  return (
    <li className="relative min-w-0" style={{ paddingLeft: depth * 16 }}>
      {depth > 0 ? (
        <span aria-hidden className="absolute bottom-2 left-2 top-2 w-px bg-border" />
      ) : null}
      <button
        type="button"
        data-subagent-directory-child-id={item.childSessionId}
        className={cn(
          "group relative flex w-full min-w-0 items-start gap-3 overflow-hidden rounded-xl text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-input-border-focused",
          variant === "running"
            ? "border border-border bg-card px-3 py-3"
            : "border border-transparent bg-surface px-3 py-2.5",
        )}
        onClick={() => onOpen(item)}
      >
        <span
          aria-hidden
          className={cn("absolute inset-y-3 left-0 w-0.5 rounded-full", tone.rail)}
        />
        <span
          aria-hidden
          className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-ui-base font-medium text-foreground-subtle"
        >
          {initial ?? <BotIcon className="size-4" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground">
              {item.title}
            </span>
            {timestamp ? (
              <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtle">
                {formatTaskRelativeTime(timestamp, intl)}
              </span>
            ) : null}
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-ui-sm">
            <span className="inline-flex min-w-0 items-center gap-1">
              <StatusIcon status={item.status} className={cn("size-3.5", tone.accent)} />
              <span className="truncate text-foreground-subtle">
                {intl.formatMessage({ id: `subagentDirectory.status.${item.status}` })}
              </span>
            </span>
            <span aria-hidden className="shrink-0 text-foreground-subtlest">
              ·
            </span>
            <span className="min-w-0 truncate font-mono text-ui-xs text-foreground-subtlest">
              {item.subagentType}
            </span>
          </span>
          {item.summary ? (
            <span className="mt-1 line-clamp-2 break-words text-ui-sm text-foreground-subtle">
              {item.summary}
            </span>
          ) : null}
          {parentTitle ? (
            <span className="mt-0.5 block truncate text-ui-xs text-foreground-subtlest">
              ↳ {parentTitle}
            </span>
          ) : null}
          {usage ? (
            <span className="mt-0.5 block truncate text-ui-xs tabular-nums text-foreground-subtle">
              {intl.formatMessage(
                {
                  id: usageIsSubtree
                    ? "subagentDirectory.usage.subtree"
                    : "subagentDirectory.usage",
                },
                {
                  input: formatTokenCount(locale, usage.inputTokens),
                  output: formatTokenCount(locale, usage.outputTokens),
                  cache: formatTokenCount(locale, usage.cacheReadTokens),
                },
              )}
            </span>
          ) : null}
          {item.capabilities && item.capabilities.length > 0 ? (
            <span className="mt-1 flex flex-wrap gap-1">
              {item.capabilities.slice(0, 4).map((capability) => (
                <span
                  key={capability}
                  className="max-w-full truncate rounded-md border border-border bg-card px-1.5 py-0.5 text-ui-xs text-foreground-subtle"
                >
                  {capability}
                </span>
              ))}
              {item.capabilities.length > 4 ? (
                <span className="rounded-md border border-border bg-card px-1.5 py-0.5 text-ui-xs text-foreground-subtlest">
                  +{item.capabilities.length - 4}
                </span>
              ) : null}
            </span>
          ) : null}
          {acceptance ? (
            <span className="mt-0.5 block text-ui-sm text-foreground-subtlest">
              {intl.formatMessage(
                { id: `subagentDirectory.hostAcceptance.${acceptance.status}` },
                {
                  passed: String(acceptance.passedCriteria),
                  total: String(acceptance.totalCriteria),
                },
              )}
            </span>
          ) : null}
        </span>
        <ChevronRightIcon
          aria-hidden
          className="mt-1 size-4 shrink-0 text-foreground-subtlest transition-transform group-hover:translate-x-0.5"
        />
      </button>
    </li>
  );
});

export const SubagentDirectorySidePane = memo(function SubagentDirectorySidePane({
  tab,
  onOpenSubagentSession,
}: {
  tab: SubagentDirectorySidePaneTab;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
}) {
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );
  return (
    <V4PaneConversationProvider scope={scope}>
      <SubagentDirectoryContents tab={tab} onOpenSubagentSession={onOpenSubagentSession} />
    </V4PaneConversationProvider>
  );
});

const SubagentDirectoryContents = memo(function SubagentDirectoryContents({
  tab,
  onOpenSubagentSession,
}: {
  tab: SubagentDirectorySidePaneTab;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
}) {
  const { intl } = useZCodeIntl();
  const { layer } = useV4Conversation();
  const [lease, setLease] = useState<SessionLease | null>(null);
  const projection = useConversationProjection(lease);
  const subagents = projection.snapshot?.subagents;
  useEffect(() => {
    const nextLease = layer.acquire(tab.parentSessionId);
    setLease(nextLease);
    return () => nextLease.release();
  }, [layer, tab.parentSessionId]);
  const directory = useSessionSubagents({
    enabled: projection.snapshot !== null,
    workspacePath: tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity,
    remoteSessionId: tab.remoteSessionId,
    sessionId: tab.parentSessionId,
    refreshKey: subagents?.revision ?? 0,
  });
  const running = subagents?.running ?? EMPTY_RUNNING;
  const endedTotal = subagents?.endedTotal ?? 0;
  const endedGroups = useMemo(
    () => groupEndedSubagents(directory.ended.items),
    [directory.ended.items],
  );
  const treeMeta = useMemo(
    () => buildDirectoryTreeMeta([...running, ...directory.ended.items]),
    [directory.ended.items, running],
  );
  const runningSorted = useMemo(
    () =>
      [...running].sort(
        (left, right) =>
          (treeMeta.get(left.childSessionId)?.order ?? 0) -
          (treeMeta.get(right.childSessionId)?.order ?? 0),
      ),
    [running, treeMeta],
  );
  const handleOpen = (item: DirectoryItem) => {
    onOpenSubagentSession(buildSubagentDirectoryOpenRequest(tab, item));
  };
  const projectionReady = projection.snapshot !== null;
  const showUnifiedEmpty =
    projectionReady &&
    running.length === 0 &&
    endedTotal === 0 &&
    directory.ended.items.length === 0 &&
    !directory.loading &&
    !directory.error;

  return (
    <div className="flex size-full min-h-0 flex-col bg-background">
      <header className="shrink-0 border-b border-border bg-background px-4 py-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span
            aria-hidden
            className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-foreground-subtle"
          >
            <NetworkIcon className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="min-w-0 truncate text-ui-base font-semibold text-foreground">
                {intl.formatMessage({ id: "subagentDirectory.title" })}
              </h2>
              {running.length > 0 ? (
                <Badge
                  variant="outline"
                  className="h-5 gap-1 border-transparent bg-warning-surface px-1.5 text-ui-xs text-warning-surface-foreground"
                >
                  <LoaderCircleIcon
                    aria-hidden
                    className="animate-spin motion-reduce:animate-none"
                  />
                  <span className="tabular-nums">{running.length}</span>
                </Badge>
              ) : null}
            </div>
            <p className="mt-0.5 truncate text-ui-sm text-foreground-subtle">
              {intl.formatMessage(
                { id: "subagentDirectory.subtitle" },
                { running: String(running.length), completed: String(endedTotal) },
              )}
            </p>
          </div>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {!projectionReady ? (
          <DirectoryLoadingBlock text={intl.formatMessage({ id: "subagentDirectory.loading" })} />
        ) : showUnifiedEmpty ? (
          <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
            <span
              aria-hidden
              className="flex size-10 items-center justify-center rounded-xl border border-border bg-surface text-foreground-subtlest"
            >
              <BotIcon className="size-5" />
            </span>
            <p className="max-w-64 text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "subagentDirectory.empty" })}
            </p>
          </div>
        ) : (
          <>
            <section>
              <h3 className="pb-1.5 text-ui-sm font-medium text-foreground-subtlest">
                {intl.formatMessage({ id: "subagentDirectory.running" })} · {running.length}
              </h3>
              {running.length > 0 ? (
                <ul className="space-y-2">
                  {runningSorted.map((item) => (
                    <DirectoryRow
                      key={item.childSessionId}
                      item={item}
                      onOpen={handleOpen}
                      variant="running"
                      depth={treeMeta.get(item.childSessionId)?.depth ?? 0}
                      parentTitle={treeMeta.get(item.childSessionId)?.parentTitle}
                    />
                  ))}
                </ul>
              ) : running.length === 0 && endedTotal > 0 ? (
                <p className="px-1 py-1 text-ui-sm text-foreground-subtlest">
                  {intl.formatMessage({ id: "subagentDirectory.runningEmpty" })}
                </p>
              ) : (
                <DirectoryEmptyBlock
                  icon={<BotIcon className="size-4" />}
                  text={intl.formatMessage({ id: "subagentDirectory.runningEmpty" })}
                />
              )}
            </section>

            <section className="mt-5">
              <h3 className="pb-1.5 text-ui-sm font-medium text-foreground-subtlest">
                {intl.formatMessage({ id: "subagentDirectory.ended" })} · {endedTotal}
              </h3>
              {directory.loading && directory.ended.items.length === 0 ? (
                <DirectoryLoadingBlock
                  text={intl.formatMessage({ id: "subagentDirectory.endedLoading" })}
                />
              ) : endedGroups.length === 0 ? (
                <DirectoryEmptyBlock
                  icon={<CheckCircle2Icon className="size-4" />}
                  text={intl.formatMessage({ id: "subagentDirectory.endedEmpty" })}
                />
              ) : (
                endedGroups.map((group, groupIndex) => (
                  <div key={group.status} className={groupIndex === 0 ? undefined : "mt-3"}>
                    <div className="flex items-center gap-1.5 pb-1 text-ui-sm font-medium text-foreground-subtlest">
                      <StatusIcon status={group.status} className="size-3.5" />
                      <span>
                        {intl.formatMessage({ id: `subagentDirectory.status.${group.status}` })} ·{" "}
                        {group.items.length}
                      </span>
                    </div>
                    <ul className="space-y-1.5">
                      {[...group.items]
                        .sort(
                          (left, right) =>
                            (treeMeta.get(left.childSessionId)?.order ?? 0) -
                            (treeMeta.get(right.childSessionId)?.order ?? 0),
                        )
                        .map((item) => (
                          <DirectoryRow
                            key={item.childSessionId}
                            item={item}
                            onOpen={handleOpen}
                            variant="ended"
                            depth={treeMeta.get(item.childSessionId)?.depth ?? 0}
                            parentTitle={treeMeta.get(item.childSessionId)?.parentTitle}
                          />
                        ))}
                    </ul>
                  </div>
                ))
              )}
              {directory.ended.nextCursor ? (
                <div className="pt-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="gap-1.5 rounded-lg text-ui-sm font-normal text-foreground-subtle hover:text-foreground"
                    disabled={directory.loading}
                    onClick={() => void directory.loadMore()}
                  >
                    {directory.loading ? (
                      <LoaderCircleIcon
                        aria-hidden
                        className="animate-spin motion-reduce:animate-none"
                      />
                    ) : null}
                    {intl.formatMessage({ id: "subagentDirectory.showMore" })}
                  </Button>
                </div>
              ) : null}
            </section>

            {directory.error ? (
              <div
                role="alert"
                className="mt-4 flex items-start gap-1.5 text-ui-sm text-destructive"
              >
                <CircleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <span>{intl.formatMessage({ id: "subagentDirectory.loadFailed" })}</span>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
});

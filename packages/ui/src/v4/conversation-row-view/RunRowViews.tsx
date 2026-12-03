import { SubagentDrilldown } from "@/v4/SubagentDrilldown.js";
import { memo, useEffect, useId, useState } from "react";
import {
  BanIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  LoaderCircleIcon,
  NetworkIcon,
  PanelRightIcon,
} from "lucide-react";
import { TID_V4_SUBAGENT_OPEN_SIDE_PANE, testId } from "@zcode/shared/test-ids";
import type { ExternalAgentRunRow, SwarmRunRow } from "@zcode/shared/zcode-protocol-v4";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import { type ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import { RowShell } from "@/v4/conversation-row-view/RowShell.js";

const SWARM_STATUS_MESSAGE_IDS: Record<SwarmRunRow["status"], string> = {
  planning: "conversation.swarm.status.planning",
  running: "conversation.swarm.status.running",
  completed: "conversation.swarm.status.completed",
  failed: "conversation.swarm.status.failed",
  cancelled: "conversation.swarm.status.cancelled",
};

const SWARM_STATUS_TONE: Record<
  SwarmRunRow["status"],
  { rail: string; accent: string; pill: string }
> = {
  planning: {
    rail: "bg-warning",
    accent: "text-warning",
    pill: "bg-warning-surface text-warning-surface-foreground",
  },
  running: {
    rail: "bg-warning",
    accent: "text-warning",
    pill: "bg-warning-surface text-warning-surface-foreground",
  },
  completed: {
    rail: "bg-success",
    accent: "text-success",
    pill: "bg-success-surface text-success-surface-foreground",
  },
  failed: {
    rail: "bg-destructive",
    accent: "text-destructive",
    pill: "bg-destructive-surface text-destructive-surface-foreground",
  },
  cancelled: {
    rail: "bg-foreground-subtlest",
    accent: "text-foreground-subtlest",
    pill: "bg-surface text-foreground-subtle",
  },
};

function SwarmStatusIcon({
  status,
  className,
}: {
  status: SwarmRunRow["status"];
  className?: string;
}) {
  switch (status) {
    case "running":
      return <LoaderCircleIcon aria-hidden className={cn("animate-spin", className)} />;
    case "planning":
      return <CircleDashedIcon aria-hidden className={className} />;
    case "completed":
      return <CheckCircle2Icon aria-hidden className={className} />;
    case "failed":
      return <CircleAlertIcon aria-hidden className={className} />;
    case "cancelled":
      return <BanIcon aria-hidden className={className} />;
  }
}

type SwarmChildStatus =
  | "running"
  | "waiting"
  | "blocked"
  | "success"
  | "failed"
  | "cancelled"
  | "finished";

const SWARM_CHILD_STATUS_TONE: Record<
  SwarmChildStatus,
  { rail: string; accent: string; labelId: string }
> = {
  running: {
    rail: "bg-brand",
    accent: "text-brand",
    labelId: "subagentDirectory.status.running",
  },
  waiting: {
    rail: "bg-warning",
    accent: "text-warning",
    labelId: "subagentDirectory.status.waiting",
  },
  blocked: {
    rail: "bg-[var(--color-danger)]",
    accent: "text-[var(--color-danger)]",
    labelId: "subagentDirectory.status.blocked",
  },
  success: {
    rail: "bg-success",
    accent: "text-success",
    labelId: "subagentDirectory.status.success",
  },
  failed: {
    rail: "bg-[var(--color-danger)]",
    accent: "text-[var(--color-danger)]",
    labelId: "subagentDirectory.status.failed",
  },
  cancelled: {
    rail: "bg-border",
    accent: "text-foreground-subtle",
    labelId: "subagentDirectory.status.cancelled",
  },
  finished: {
    rail: "bg-border",
    accent: "text-foreground-subtle",
    labelId: "conversation.swarm.agentStatus.finished",
  },
};

function resolveSwarmChildStatus(
  runStatus: SwarmRunRow["status"],
  liveStatus: "running" | "waiting" | "blocked" | undefined,
): SwarmChildStatus {
  if (liveStatus) return liveStatus;
  if (runStatus === "completed") return "success";
  if (runStatus === "failed") return "failed";
  if (runStatus === "cancelled") return "cancelled";
  if (runStatus === "planning") return "waiting";
  return "finished";
}

function SwarmChildStatusIcon({
  status,
  className,
}: {
  status: SwarmChildStatus;
  className?: string;
}) {
  if (status === "running") {
    return (
      <LoaderCircleIcon
        aria-hidden
        className={cn("animate-spin motion-reduce:animate-none", className)}
      />
    );
  }
  if (status === "waiting") return <CircleDashedIcon aria-hidden className={className} />;
  if (status === "blocked" || status === "failed") {
    return <CircleAlertIcon aria-hidden className={className} />;
  }
  if (status === "cancelled") return <BanIcon aria-hidden className={className} />;
  if (status === "finished") return <CircleDashedIcon aria-hidden className={className} />;
  return <CheckCircle2Icon aria-hidden className={className} />;
}

function swarmInitial(title: string): string | null {
  const first = Array.from(title.trim())[0];
  return first ? first.toUpperCase() : null;
}

export const SwarmRunRowView = memo(function SwarmRunRowView({
  row,
  context,
}: {
  row: SwarmRunRow;
  context: ConversationRowRenderContext;
}) {
  const { intl } = useZCodeIntl();
  const parentSessionId = context.sessionId;
  const openChildSession = context.onOpenSubagentSession;
  const openDirectory = context.onOpenSubagentDirectory;
  const tone = SWARM_STATUS_TONE[row.status];
  const statusLabel = intl.formatMessage({ id: SWARM_STATUS_MESSAGE_IDS[row.status] });
  const relativeTime = formatTaskRelativeTime(row.createdAt, intl);
  const headerMeta =
    row.taskCount !== undefined
      ? intl.formatMessage(
          { id: "conversation.swarm.headerMeta" },
          { count: String(row.taskCount), time: relativeTime },
        )
      : relativeTime;
  const openDirectoryForRow =
    parentSessionId && openDirectory
      ? () =>
          openDirectory({
            parentSessionId,
            rootSessionId: context.rootSessionId ?? parentSessionId,
          })
      : null;
  return (
    <RowShell rowId={row.rowId}>
      <section
        className="my-2 rounded-xl border border-border bg-card px-3 py-3"
        data-row-kind="swarmRun"
        data-swarm-run-id={row.swarmRunId}
        data-status={row.status}
        data-testid={`swarm-run-${row.swarmRunId}`}
        aria-label={intl.formatMessage({ id: "conversation.swarm.title" })}
      >
        <header className="flex min-w-0 items-start gap-2.5">
          <span
            aria-hidden
            className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-foreground-subtle"
          >
            <NetworkIcon className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 truncate text-ui-base font-medium text-foreground">
                {intl.formatMessage({ id: "conversation.swarm.title" })}
              </span>
              <Badge
                variant="outline"
                className={cn(
                  "h-5 gap-1 border-transparent px-1.5 text-ui-xs font-medium",
                  tone.pill,
                )}
                data-testid={`swarm-run-status-${row.swarmRunId}`}
              >
                <SwarmStatusIcon status={row.status} className="size-2.5" />
                {statusLabel}
              </Badge>
              <span className="ml-auto shrink-0 whitespace-nowrap text-ui-sm tabular-nums text-foreground-subtle">
                {headerMeta}
              </span>
            </div>
          </div>
        </header>
        {row.childSessionIds?.length ? (
          <ul
            className="mt-2.5 grid gap-2 sm:grid-cols-2"
            aria-label={intl.formatMessage({ id: "conversation.swarm.agents" })}
          >
            {row.childSessionIds.map((childSessionId, index) => {
              const role = row.childAgentTypes?.[childSessionId];
              const title =
                role ??
                intl.formatMessage(
                  { id: "conversation.swarm.childTitle" },
                  { index: String(index + 1) },
                );
              const agentStatus = resolveSwarmChildStatus(
                row.status,
                context.subagentRuntimeStatusById?.[childSessionId],
              );
              const agentTone = SWARM_CHILD_STATUS_TONE[agentStatus];
              const agentStatusLabel = intl.formatMessage({ id: agentTone.labelId });
              if (!parentSessionId || !openChildSession) {
                return (
                  <SwarmChildPreview
                    key={childSessionId}
                    childSessionId={childSessionId}
                    title={title}
                    status={row.status}
                    context={context}
                  />
                );
              }
              return (
                <li key={childSessionId} className="min-w-0">
                  <button
                    type="button"
                    className="group relative flex w-full min-w-0 cursor-pointer items-center gap-2.5 overflow-hidden rounded-lg border border-border bg-surface py-2 pl-3 pr-2 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-input-border-focused"
                    aria-label={intl.formatMessage(
                      { id: "conversation.swarm.openChild" },
                      { title },
                    )}
                    data-testid={testId(TID_V4_SUBAGENT_OPEN_SIDE_PANE, childSessionId)}
                    onClick={() =>
                      openChildSession({
                        rootSessionId: context.rootSessionId ?? parentSessionId,
                        parentSessionId,
                        childSessionId,
                        subagentType: role ?? "swarm-task",
                        title,
                      })
                    }
                  >
                    <span
                      aria-hidden
                      className={cn("absolute inset-y-2 left-0 w-0.5 rounded-full", agentTone.rail)}
                    />
                    <span
                      aria-hidden
                      className={cn(
                        "flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-ui-sm font-semibold",
                        agentTone.accent,
                      )}
                    >
                      {swarmInitial(title) ?? <NetworkIcon className="size-3.5" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui-base font-medium text-foreground">
                        {title}
                      </span>
                      <span className="mt-0.5 flex min-w-0 items-center gap-1 text-ui-sm text-foreground-subtle">
                        <SwarmChildStatusIcon
                          status={agentStatus}
                          className={cn("size-3 shrink-0", agentTone.accent)}
                        />
                        <span className="truncate">
                          {agentStatusLabel} · #{index + 1}
                        </span>
                      </span>
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className="size-4 shrink-0 text-foreground-subtlest transition-transform motion-reduce:transition-none group-hover:translate-x-0.5"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
        {row.summary ? (
          <p className="mt-2.5 line-clamp-2 break-words text-ui-sm text-foreground-subtle">
            {row.summary}
          </p>
        ) : null}
        {row.status === "completed" || row.status === "failed" || row.status === "cancelled" ? (
          <p
            className="mt-1.5 text-ui-sm text-foreground-subtlest"
            data-testid={`swarm-run-acceptance-${row.swarmRunId}`}
          >
            {intl.formatMessage({
              id: `conversation.swarm.acceptance.${row.outcomeAcceptance ?? "unknown"}`,
            })}
          </p>
        ) : null}
        {openDirectoryForRow ? (
          <footer className="mt-2.5 border-t border-border pt-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-1 h-7 gap-1.5 rounded-lg px-2 text-ui-sm font-normal text-foreground-subtle hover:text-foreground"
              aria-label={intl.formatMessage({ id: "conversation.swarm.openDirectoryAction" })}
              data-testid={`swarm-run-open-directory-${row.swarmRunId}`}
              onClick={openDirectoryForRow}
            >
              <PanelRightIcon className="size-3.5" />
              {intl.formatMessage({ id: "conversation.swarm.openDirectory" })}
            </Button>
          </footer>
        ) : null}
      </section>
    </RowShell>
  );
});

function SwarmChildPreview({
  childSessionId,
  title,
  status,
  context,
}: {
  childSessionId: string;
  title: string;
  status: SwarmRunRow["status"];
  context: ConversationRowRenderContext;
}) {
  const { intl } = useZCodeIntl();
  // 无侧板宿主（手机/紧凑模式）只保留内联预览；默认收起，避免为每个子会话立刻建订阅。
  const [collapsed, setCollapsed] = useState(true);
  const outputId = useId();
  const tone = SWARM_STATUS_TONE[status];
  return (
    <li className="min-w-0">
      <div className="overflow-hidden rounded-lg border border-border bg-surface">
        <button
          type="button"
          className="flex w-full min-w-0 cursor-pointer items-center gap-2.5 px-2.5 py-2 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-input-border-focused"
          aria-expanded={!collapsed}
          aria-controls={outputId}
          data-testid={`swarm-child-output-toggle-${childSessionId}`}
          onClick={() => setCollapsed((current) => !current)}
        >
          <span
            aria-hidden
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-ui-sm font-semibold",
              tone.accent,
            )}
          >
            {swarmInitial(title) ?? <NetworkIcon className="size-3.5" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-ui-base font-medium text-foreground">{title}</span>
            <span className="block truncate text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "chat.toolCall.agent.output" })}
            </span>
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-foreground-subtlest transition-transform",
              !collapsed && "rotate-180",
            )}
          />
        </button>
        {!collapsed ? (
          <div id={outputId} className="border-t border-border bg-background px-2 py-2">
            <SubagentDrilldown childSessionId={childSessionId} context={context} />
          </div>
        ) : null}
      </div>
    </li>
  );
}

export function ExternalAgentRunRowView({
  row,
  context,
}: {
  row: ExternalAgentRunRow;
  context: ConversationRowRenderContext;
}) {
  const { intl } = useZCodeIntl();
  const [respondingRequestIds, setRespondingRequestIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    const activeIds = new Set((row.pendingPermissions ?? []).map((request) => request.requestId));
    setRespondingRequestIds((current) => {
      const next = new Set([...current].filter((requestId) => activeIds.has(requestId)));
      return next.size === current.size ? current : next;
    });
  }, [row.pendingPermissions]);

  return (
    <section
      className="my-2 rounded-xl border border-border bg-muted/20 px-4 py-3"
      data-external-agent-run-id={row.runId}
    >
      <header className="flex items-center justify-between gap-3 text-sm">
        <strong>OpenCode CLI{row.modelId ? ` · ${row.modelId}` : ""}</strong>
        <span className="text-muted-foreground">{row.status}</span>
      </header>
      <p className="mt-2 whitespace-pre-wrap break-words text-sm">{row.promptText}</p>
      {(row.pendingPermissions ?? []).map((request) => (
        <section
          key={request.requestId}
          className="mt-3 space-y-2 rounded-lg border border-warning/40 bg-warning/5 p-3"
          data-testid={`opencode-permission-${request.requestId}`}
        >
          <h3 className="text-sm font-semibold">
            {intl.formatMessage({ id: "conversation.openCode.permission.title" })}
          </h3>
          <p className="text-sm text-muted-foreground">{request.title}</p>
          {request.inputSummary ? (
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
              {request.inputSummary}
            </pre>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {request.options.map((option) => (
              <Button
                key={option.optionId}
                type="button"
                size="sm"
                variant="outline"
                disabled={
                  !context.onRespondOpenCodePermission ||
                  respondingRequestIds.has(request.requestId)
                }
                data-testid={`opencode-permission-option-${request.requestId}-${option.optionId}`}
                onClick={() => {
                  const respond = context.onRespondOpenCodePermission;
                  if (!respond || respondingRequestIds.has(request.requestId)) return;
                  setRespondingRequestIds((current) => new Set(current).add(request.requestId));
                  void respond({
                    commandId: row.commandId,
                    runId: row.runId,
                    opencodeSessionId: request.opencodeSessionId,
                    requestId: request.requestId,
                    optionId: option.optionId,
                  }).catch(() => {
                    setRespondingRequestIds((current) => {
                      const next = new Set(current);
                      next.delete(request.requestId);
                      return next;
                    });
                  });
                }}
              >
                {option.name || option.kind}
              </Button>
            ))}
          </div>
        </section>
      ))}
      {row.tools.length > 0 ? (
        <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
          {row.tools.map((tool) => (
            <li key={tool.toolCallId}>
              {tool.title} · {tool.status}
            </li>
          ))}
        </ul>
      ) : null}
      {row.output.text ? (
        <div className="mt-3 whitespace-pre-wrap break-words text-sm">{row.output.text}</div>
      ) : null}
      {row.diagnosticCode ? (
        <p className="mt-2 text-xs text-destructive">{row.diagnosticCode}</p>
      ) : null}
    </section>
  );
}

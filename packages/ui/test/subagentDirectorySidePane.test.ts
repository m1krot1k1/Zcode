import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import type { SubagentDirectorySidePaneTab } from "@/lib/workspaceSidePane.js";

vi.mock("@/components/ui/button.js", () => ({
  Button: ({ children, ...props }: { children: ReactNode; [key: string]: unknown }) =>
    createElement("button", props, children),
}));

vi.mock("@/hooks/useSessionSubagents.js", () => ({
  useSessionSubagents: () => ({
    error: null,
    loading: false,
    loadMore: vi.fn(),
    refresh: vi.fn(),
    revision: 2,
    ended: {
      total: 21,
      nextCursor: "cursor",
      items: [
        {
          childSessionId: "child-failed",
          subagentType: "general-purpose",
          title: "Run verification",
          summary: "Provider request failed",
          status: "failed",
          hostAcceptance: {
            status: "unknown",
            passedCriteria: 1,
            totalCriteria: 2,
          },
          endedAt: Date.now() - 60_000,
        },
      ],
    },
  }),
}));

vi.mock("@/v4/V4ConversationContext.js", () => ({
  V4PaneConversationProvider: ({ children }: { children: ReactNode }) => children,
  useV4Conversation: () => ({
    layer: { acquire: vi.fn(() => ({ release: vi.fn() })) },
  }),
}));

vi.mock("@/v4/useConversationProjection.js", () => ({
  useConversationProjection: () => ({
    snapshot: {
      subagents: {
        revision: 2,
        childSessionIds: ["child-running", "child-failed"],
        running: [
          {
            childSessionId: "child-running",
            subagentType: "Explore",
            title: "Inspect source tree",
            status: "blocked",
            startedAt: Date.now() - 5_000,
          },
        ],
        endedTotal: 21,
      },
    },
  }),
}));

vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({
    intl: {
      formatMessage: (descriptor: { id: string }, values?: Record<string, string>) =>
        values ? `${descriptor.id}:${Object.values(values).join("/")}` : descriptor.id,
    },
  }),
}));

const tab: SubagentDirectorySidePaneTab = {
  id: "subagent-directory:workspace:root:parent",
  type: "subagent-directory",
  workspaceKey: "ssh://host/workspace",
  workspacePath: "/workspace",
  workspaceIdentity: "ssh://host/workspace",
  remoteSessionId: "remote-session",
  rootSessionId: "root-session",
  parentSessionId: "parent-session",
};

describe("SubagentDirectorySidePane", () => {
  it("renders running cards and grouped ended rows with status, summary, and acceptance", async () => {
    const { SubagentDirectorySidePane } = await import("@/app-shell/SubagentDirectorySidePane.js");
    const html = renderToStaticMarkup(
      createElement(SubagentDirectorySidePane, {
        tab,
        onOpenSubagentSession: vi.fn(),
      }),
    );

    expect(html).toContain("subagentDirectory.title");
    expect(html).toContain("subagentDirectory.subtitle:1/21");
    expect(html).toContain("subagentDirectory.running · 1");
    expect(html).toContain("Inspect source tree");
    expect(html).toContain("Explore");
    expect(html).toContain("subagentDirectory.status.blocked");
    expect(html).toContain('data-subagent-directory-child-id="child-running"');
    expect(html).toContain("subagentDirectory.ended · 21");
    expect(html).toContain("Provider request failed");
    expect(html).toContain("subagentDirectory.status.failed");
    expect(html).toContain("subagentDirectory.hostAcceptance.unknown:1/2");
    expect(html).toContain("subagentDirectory.showMore");
  });

  it("builds a scoped detail request that preserves remote workspace identity", async () => {
    const { buildSubagentDirectoryOpenRequest } =
      await import("@/app-shell/SubagentDirectorySidePane.js");
    expect(
      buildSubagentDirectoryOpenRequest(tab, {
        childSessionId: "child-failed",
        subagentType: "Explore",
        title: "Inspect source tree",
        status: "failed",
      }),
    ).toEqual({
      workspacePath: "/workspace",
      workspaceIdentity: "ssh://host/workspace",
      remoteSessionId: "remote-session",
      rootSessionId: "root-session",
      parentSessionId: "parent-session",
      childSessionId: "child-failed",
      subagentType: "Explore",
      title: "Inspect source tree",
    });
  });
});

describe("resolveLiveAgentsDirectoryKey", () => {
  const baseSnapshot = (overrides: Record<string, unknown>): ConversationSnapshot =>
    ({
      sessionId: "session-1",
      control: { phase: "running", activeWorks: [] },
      rows: { window: [], totalCount: 0, firstRowId: 0 },
      subagents: { revision: 1, childSessionIds: [], running: [], endedTotal: 0 },
      ...overrides,
    }) as unknown as ConversationSnapshot;

  const options = {
    compactForRemoteControl: false,
    focused: true,
    hasDirectoryOpener: true,
    isMobileTextInputViewport: false,
    readOnly: false,
    runtimeReady: true,
    selectionSideChat: false,
    sessionId: "session-1",
    status: "live" as const,
  };

  it("opens for a directly launched running subagent without a swarm row", async () => {
    const { resolveLiveAgentsDirectoryKey } =
      await import("@/v4/session-pane/useSessionPaneSideTabs.js");
    const snapshot = baseSnapshot({
      subagents: {
        revision: 2,
        childSessionIds: ["child-a"],
        running: [
          { childSessionId: "child-a", subagentType: "Explore", title: "A", status: "running" },
        ],
        endedTotal: 0,
      },
    });
    expect(resolveLiveAgentsDirectoryKey({ ...options, snapshot })).toBe("subagents:child-a");
  });

  it("prefers the running swarm row key and respects the existing guards", async () => {
    const { resolveLiveAgentsDirectoryKey } =
      await import("@/v4/session-pane/useSessionPaneSideTabs.js");
    const swarmRow = {
      rowId: 1,
      turnId: "turn-1",
      createdAt: 1,
      createdAtSeq: 1,
      kind: "swarmRun" as const,
      swarmRunId: "swarm-9",
      status: "running" as const,
      childSessionIds: ["child-a"],
    };
    const snapshot = baseSnapshot({ rows: { window: [swarmRow] } });
    expect(resolveLiveAgentsDirectoryKey({ ...options, snapshot })).toBe("swarm:swarm-9");
    expect(resolveLiveAgentsDirectoryKey({ ...options, snapshot, readOnly: true })).toBeUndefined();
    expect(
      resolveLiveAgentsDirectoryKey({ ...options, snapshot, compactForRemoteControl: true }),
    ).toBeUndefined();
    expect(resolveLiveAgentsDirectoryKey({ ...options, snapshot, focused: false })).toBeUndefined();
  });
});

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBbContext, useBbNavigate, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { BranchToolbar } from "@/components/BranchToolbar";
import { ChangesList, readStoredViewMode, writeStoredViewMode, type ViewMode } from "@/components/ChangesList";
import { CommitBox } from "@/components/CommitBox";
import { ChoiceDialog, ConfirmDialog, PromptDialog } from "@/components/GitDialogs";
import { DiffView, type DiffTarget } from "@/components/DiffView";
import { FileHistoryPanel } from "@/components/FileHistoryPanel";
import { HistoryView } from "@/components/HistoryView";
import { StashList } from "@/components/StashList";
import { RailResizeHandle } from "@/components/RailResizeHandle";
import { diffNavigation } from "@/lib/diff-navigation";
import { openDiffInPanel } from "@/lib/open-diff-panel";
import { acquireRailInset, syncRailInset } from "@/lib/rail-inset";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { subscribeGitDiff } from "@/lib/git-diff-bus";
import { RAIL_EVENT, initializeRailOpen, readPinnedRoot, writePinnedRoot, writeStoredOpen } from "@/lib/rail-state";
import { useRailWidthPx } from "@/lib/rail-width";
import type { GitAction, GitChange, GitStatus, RootChoice } from "../shared";
import type { rpcContract } from "../contract";

const STATUS_POLL_MS = 5000;
const REPO_POLL_MS = 1500;

const RAIL_TABS = [
  { id: "changes", label: "Changes", title: "Staged and unstaged changes" },
  { id: "graph", label: "Graph", title: "Every branch, remote and tag" },
  { id: "history", label: "Branch history", title: "Commits on the checked-out branch" },
  { id: "file", label: "File history", title: "Commits that touched one file" },
  { id: "stash", label: "Stashes", title: "Stashed changes" },
] as const;

type RailTab = (typeof RAIL_TABS)[number]["id"];
/** Per-thread commit state slot — keeps message + AI generation flag
 * and error banner isolated when switching BB threads. GitRail is mounted once per window,
 * so a Map keyed by threadId gives each thread its own draft. */
interface ThreadCommitState {
  message: string;
  generating: boolean;
  error: string | null;
}

/** Mounted once per BB window. Navigation never owns or unmounts the panel. */
export function GitRail() {
  const rpc = useRpc<typeof rpcContract>();
  const { threadId, projectId } = useBbContext();
  const appNavigate = useBbNavigate();
  const { values, isLoading: settingsLoading } = useSettings();
  const compact = useIsCompactViewport();
  const railWidthPx = useRailWidthPx();
  const portalScopeProps = usePortalScopeProps();
  const insetHolderId = useRef(`git:window:${Math.random().toString(36).slice(2)}`).current;
  const initialized = useRef(false);

  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState(false);

  // Pinned workspace root (same selector flow as bb-plugin-file-tree).
  const [selectedId, setSelectedId] = useState<string | null>(readPinnedRoot);
  const [choices, setChoices] = useState<RootChoice[]>([]);
  const [loadingRoots, setLoadingRoots] = useState(true);
  const [rootError, setRootError] = useState<string | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);

  // Repo picker.
  const [repo, setRepo] = useState(".");
  const [repos, setRepos] = useState<string[]>(["."]);
  const [reposPending, setReposPending] = useState(false);

  // Status.
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [manualTick, setManualTick] = useState(0);

  // Tab / detail / drafts.
  const [tab, setTab] = useState<RailTab>("changes");
  const [viewMode, setViewMode] = useState<ViewMode>(readStoredViewMode);
  const [message, setMessage] = useState("");
  const [diffFile, setDiffFile] = useState<GitChange | null>(null);
  const [diffStaged, setDiffStaged] = useState(false);
  const [historyToken, setHistoryToken] = useState(0);
  const [stashToken, setStashToken] = useState(0);
  const [fileHistoryPath, setFileHistoryPath] = useState<string | null>(null);

  // Dialogs.
  const [confirm, setConfirm] = useState<{
    message: string;
    confirmLabel: string;
    destructive: boolean;
    run: () => Promise<boolean>;
  } | null>(null);
  const [branchPrompt, setBranchPrompt] = useState(false);
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);

  const confirmDiscard = values?.confirmDiscard !== false;
  const autoRefresh = values?.autoRefresh !== false;

  /* ------------------------ per-thread commit state -------------------- */
  /**
   * GitRail is a single window-level instance, but commit messages and AI
   * generation must be isolated per BB thread. This Map stores the latest
   * message and generating flag for each threadId; the useEffect below swaps
   * them in/out of React state when threads change.
   */
  const threadCommitStateRef = useRef(new Map<string, ThreadCommitState>());
  /** Tracks the active threadId for async callbacks (RPC .then chains),
   *  which may resolve after the user has already switched threads. */
  const currentThreadIdRef = useRef(threadId ?? "");

  /* -------------------------------- rail open state ------------------ */
  useEffect(() => {
    if (settingsLoading || initialized.current) return;
    initialized.current = true;
    if (compact) writeStoredOpen(false);
    setOpen(compact ? false : initializeRailOpen(values?.openByDefault !== false));
    setReady(true);
  }, [compact, settingsLoading, values?.openByDefault]);

  useEffect(() => {
    const onRailEvent = (event: Event) => {
      const next = (event as CustomEvent<boolean>).detail;
      if (typeof next === "boolean") setOpen(next);
    };
    window.addEventListener(RAIL_EVENT, onRailEvent);
    return () => window.removeEventListener(RAIL_EVENT, onRailEvent);
  }, []);

  /* ------------------------ per-thread commit state swap ---------------- */
  /**
   * When the BB thread changes, swap the commit message, AI-generation
   * flag, and error between React state and the per-thread Map slot. This ensures
   * each thread keeps its own draft and error banner — switching threads does
   * not carry text, in-flight generation, or errors across.
   *
   * message/generating/error are read from the closure of the render that triggered
   * this threadId change, so the *previous* thread's values are saved before
   * the new thread's values are loaded.
   */
  useEffect(() => {
    const key = threadId ?? "";
    // Save current state to the previous thread's slot.
    const prevEntry = threadCommitStateRef.current.get(currentThreadIdRef.current);
    if (prevEntry !== undefined) {
      prevEntry.message = message;
      prevEntry.generating = generating;
      prevEntry.error = error;
    } else {
      threadCommitStateRef.current.set(currentThreadIdRef.current, { message, generating, error });
    }
    currentThreadIdRef.current = key;
    // Restore the new thread's state (or initialise defaults).
    const entry = threadCommitStateRef.current.get(key);
    if (entry !== undefined) {
      setMessage(entry.message);
      setGenerating(entry.generating);
      setError(entry.error);
    } else {
      setMessage("");
      setGenerating(false);
      setError(null);
      threadCommitStateRef.current.set(key, { message: "", generating: false, error: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId]);

  /* -------------------------------- root choices --------------------- */
  const pinnedThreadId = selectedId?.startsWith("thread:") ? selectedId.slice(7) : null;
  /** Thread the selector last followed, so the follow branch fires only on a
   *  real thread switch — not on re-renders from pinning — like
   *  bb-plugin-file-tree. */
  const lastFollowedThread = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    setLoadingRoots(true);
    void rpc
      .call("listRootChoices", { currentThreadId: threadId, pinnedThreadId })
      .then(({ choices: next }) => {
        if (cancelled) return;
        setChoices(next);
        setRootError(null);
        // Opening a thread follows that thread's checkout: switching threads
        // re-points the selection, mirroring bb-plugin-file-tree. The pinned
        // choice is what New Thread keeps — there is no thread to follow.
        // git prefers the thread workspace (a local checkout) over a project
        // source, since git only runs against roots on this machine.
        if (threadId !== null && lastFollowedThread.current !== threadId) {
          lastFollowedThread.current = threadId;
          const follow = next.find((choice) => choice.id === `thread:${threadId}`)
            ?? next.find((choice) => choice.projectId !== null && choice.projectId === projectId);
          if (follow !== undefined) {
            if (follow.id !== selectedId) {
              setSelectedId(follow.id);
              writePinnedRoot(follow.id);
            }
            return;
          }
        }
        if (selectedId === null) {
          const preferred =
            next.find((choice) => choice.id === `thread:${threadId}`) ??
            next.find((choice) => choice.projectId !== null && choice.projectId === projectId) ??
            next[0];
          if (preferred !== undefined) {
            setSelectedId(preferred.id);
            writePinnedRoot(preferred.id);
          }
        }
      })
      .catch((cause) => {
        if (!cancelled) setRootError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoadingRoots(false);
      });
    return () => {
      cancelled = true;
    };
    // selectedId is read for the follow and first-pick branches, but kept out of
    // the deps so pinning does not re-run the root listing every time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc, threadId, projectId, pinnedThreadId, refreshCount]);

  const chosen = choices.find((choice) => choice.id === selectedId) ?? null;
  const rootId = chosen?.workspace.rootId ?? null;
  const railOpen = ready && open;

  /* -------------------------------- repo list ------------------------ */
  useEffect(() => {
    if (!railOpen || rootId === null) return;
    let cancelled = false;
    setRepo(".");
    setRepos(["."]);
    setReposPending(false);
    const load = async (rescan: boolean): Promise<void> => {
      try {
        const result = await rpc.call("listRepos", { rootId, rescan });
        if (cancelled) return;
        setRepos(result.repos);
        setReposPending(result.pending);
        if (result.pending) {
          window.setTimeout(() => void load(false), REPO_POLL_MS);
        }
      } catch {
        if (!cancelled) setReposPending(false);
      }
    };
    void load(false);
    return () => {
      cancelled = true;
    };
  }, [rpc, railOpen, rootId]);

  /* -------------------------------- status reads --------------------- */
  const readStatus = useCallback(
    async (sync: boolean = true): Promise<void> => {
      if (rootId === null) return;
      try {
        const result = await rpc.call("status", { rootId, repo, sync });
        setStatus(result);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [rpc, rootId, repo],
  );

  const dismissError = useCallback((): void => {
    setError(null);
    const entry = threadCommitStateRef.current.get(currentThreadIdRef.current);
    if (entry !== undefined) entry.error = null;
  }, []);

  /* Errors persist for at least a minute so the user can read git's
   * message — the 5s poll no longer wipes them, and a successful action
   * still dismisses them immediately. */
  useEffect(() => {
    if (error === null) return;
    const timer = window.setTimeout(dismissError, 60_000);
    return () => window.clearTimeout(timer);
  }, [error, dismissError]);

  useEffect(() => {
    if (!railOpen || rootId === null) return;
    let cancelled = false;
    const tick = (): void => {
      if (cancelled || document.hidden) return;
      void readStatus();
    };
    void readStatus();
    const interval = autoRefresh ? window.setInterval(tick, STATUS_POLL_MS) : null;
    const onVisible = (): void => {
      if (!document.hidden) tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      if (interval !== null) window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [railOpen, rootId, readStatus, autoRefresh, manualTick]);

  /* -------------------------------- actions -------------------------- */
  /**
   * `stateKey` routes the error banner and the success bookkeeping to a thread
   * other than the active one: the auto-commit that follows a generation can
   * resolve while the user is already on another thread. The live banner and
   * the visible view's refresh run only when that key is still active.
   */
  const runAction = useCallback(
    async (
      input: {
        action: GitAction;
        file?: string;
        message?: string;
        branch?: string;
        /** Only read for rename_branch: the branch's new name. */
        newBranch?: string;
        /** Only read for delete_branch: `-D` instead of `-d`. */
        force?: boolean;
        stash?: string;
        /** Only read for stash_push: stashes staged changes only (--staged). */
        stagedOnly?: boolean;
        /** Only read for push: publish a branch with no upstream. */
        setUpstream?: boolean;
      },
      stateKey?: string,
    ): Promise<boolean> => {
      if (rootId === null) return false;
      const key = stateKey ?? currentThreadIdRef.current;
      setBusy(true);
      try {
        const result = await rpc.call("act", { rootId, repo, ...input });
        const live = key === currentThreadIdRef.current;
        if (result.ok) {
          if (live) setError(null);
          const entry = threadCommitStateRef.current.get(key);
          if (entry !== undefined) entry.error = null;
          if (live) {
            await readStatus(false);
            setHistoryToken((token) => token + 1);
            setStashToken((token) => token + 1);
          }
          return true;
        }
        if (live) setError(result.error);
        const entry = threadCommitStateRef.current.get(key);
        if (entry !== undefined) entry.error = result.error;
        return false;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (key === currentThreadIdRef.current) setError(message);
        const entry = threadCommitStateRef.current.get(key);
        if (entry !== undefined) entry.error = message;
        return false;
      } finally {
        setBusy(false);
      }
    },
    [rpc, rootId, repo, readStatus],
  );

  /**
   * Show a diff. Prefers a real tab in BB's built-in side panel; when this
   * window has no thread-scoped navigator (the New Thread compose screen, where
   * threadId is null and GitHeaderAction does not mount), it falls back to the
   * app-wide navigator so openThreadPanel can target the compose surface's
   * panel. If the surface still declines, it returns false and the caller keeps
   * the rail's own drawer.
   */
  const openDiff = useCallback(
    (target: DiffTarget): boolean => {
      if (selectedId === null) return false;
      const navigate = threadId !== null ? diffNavigation(threadId) : appNavigate;
      if (navigate === null) return false;
      return openDiffInPanel(navigate, { rootKey: selectedId, repo, target });
    },
    [threadId, appNavigate, selectedId, repo],
  );
  /**
   * Chat messages can carry a "show git diff" button (rendered by ChatPathBridge)
   * that calls `requestGitDiffFile`. The rail is the only surface with the pinned
   * root + repo, so it owns the bus listener. A ref keeps the closure current
   * across re-renders without re-subscribing.
   */
  const openDiffRef = useRef(openDiff);
  openDiffRef.current = openDiff;
  useEffect(
    () =>
      subscribeGitDiff((request) => {
        writeStoredOpen(true);
        openDiffRef.current({ kind: "working", file: request.file, staged: false });
      }),
    [],
  );

  const openFileHistory = useCallback(
    (file: string): void => {
      setFileHistoryPath(file);
      setTab("file");
    },
    [],
  );

  /** Discard flows ask first (unless the setting says never). */
  const requestDiscard = (message: string, file?: string): void => {
    const execute = (): Promise<boolean> => runAction({ action: "revert", ...(file !== undefined ? { file } : {}) });
    if (!confirmDiscard) {
      void execute();
      return;
    }
    setConfirm({ message, confirmLabel: "Discard", destructive: true, run: execute });
  };

  /** Bulk discard uses `revert_all`: `revert` requires a file and would fail. */
  const requestDiscardAll = (): void => {
    const execute = (): Promise<boolean> => runAction({ action: "revert_all" });
    if (!confirmDiscard) {
      void execute();
      return;
    }
    setConfirm({
      message: "Discard all unstaged changes? This cannot be undone.",
      confirmLabel: "Discard all",
      destructive: true,
      run: execute,
    });
  };

  /**
   * Push / sync on a branch with no upstream would fail outright. Ask once,
   * then publish: push --set-upstream origin HEAD creates the remote branch
   * and points the local one at it. (Sync degrades to a plain publish — a
   * pull has nothing to pull from before the branch exists remotely.)
   */
  const requestSyncAction = (action: "push" | "sync"): void => {
    if (status !== null && !status.hasUpstream) {
      setConfirm({
        message: `Branch "${status.branch}" has no upstream. Publish it to origin?`,
        confirmLabel: "Publish",
        destructive: false,
        run: () => runAction({ action: "push", setUpstream: true }),
      });
      return;
    }
    void runAction({ action });
  };

  const commitNow = (): void => {
    setCommitting(true);
    void runAction({ action: "commit", message }).then((ok) => {
      setCommitting(false);
      if (ok) {
        setMessage("");
        // Persist the cleared draft to the current thread's slot.
        const entry = threadCommitStateRef.current.get(threadId ?? "");
        if (entry !== undefined) {
          entry.message = "";
          entry.error = null;
        }
      }
    });
  };

  const handleGenerateCommitMessage = (): void => {
    if (rootId === null || selectedId === null || stagedCount === 0) return;
    const threadKey = threadId ?? "";
    setGenerating(true);
    const initialEntry = threadCommitStateRef.current.get(threadKey) ?? { message: "", generating: true, error: null };
    initialEntry.generating = true;
    initialEntry.error = null;
    threadCommitStateRef.current.set(threadKey, initialEntry);
    if (currentThreadIdRef.current === threadKey) {
      setError(null);
    }
    void rpc
      .call("generateCommitMessage", { rootId, repo, rootKey: selectedId })
      .then((result) => {
        if (result.ok) {
          // Always save to the originating thread's slot.
          const entry = threadCommitStateRef.current.get(threadKey) ?? { message: "", generating: false, error: null };
          entry.message = result.message;
          entry.error = null;
          threadCommitStateRef.current.set(threadKey, entry);
          // Update the UI only if we are still on the same thread.
          if (currentThreadIdRef.current === threadKey) {
            setMessage(result.message);
            setError(null);
          }
          // Auto-commit (setting): the generated message is committed right
          // away, without pressing Commit. It targets the repo captured when
          // the generation started, so switching threads while the agent works
          // no longer drops the commit — only the on-screen feedback follows
          // the originating thread's slot.
          if (values?.autoCommitAfterGenerate === true) {
            const onOriginatingThread = (): boolean => currentThreadIdRef.current === threadKey;
            if (onOriginatingThread()) setCommitting(true);
            void runAction({ action: "commit", message: result.message }, threadKey).then((ok) => {
              if (onOriginatingThread()) setCommitting(false);
              if (ok) {
                const saved = threadCommitStateRef.current.get(threadKey);
                if (saved !== undefined) {
                  saved.message = "";
                  saved.error = null;
                }
                if (onOriginatingThread()) setMessage("");
              }
            });
          }
        } else {
          const entry = threadCommitStateRef.current.get(threadKey) ?? { message: "", generating: false, error: null };
          entry.error = result.error;
          threadCommitStateRef.current.set(threadKey, entry);
          if (currentThreadIdRef.current === threadKey) {
            setError(result.error);
          }
        }
      })
      .catch((cause) => {
        const errorMsg = cause instanceof Error ? cause.message : String(cause);
        const entry = threadCommitStateRef.current.get(threadKey) ?? { message: "", generating: false, error: null };
        entry.error = errorMsg;
        threadCommitStateRef.current.set(threadKey, entry);
        if (currentThreadIdRef.current === threadKey) {
          setError(errorMsg);
        }
      })
      .finally(() => {
        const entry = threadCommitStateRef.current.get(threadKey) ?? { message: "", generating: false, error: null };
        entry.generating = false;
        threadCommitStateRef.current.set(threadKey, entry);
        if (currentThreadIdRef.current === threadKey) {
          setGenerating(false);
        }
      });
  };

  /* -------------------------------- layout --------------------------- */
  useLayoutEffect(() => {
    if (!railOpen || compact) {
      syncRailInset();
      return;
    }
    return acquireRailInset(insetHolderId);
  }, [compact, insetHolderId, railOpen]);

  if (!ready) return null;

  const isRepo = status?.isRepo === true;
  const stagedCount = (status?.changes ?? []).filter((c) => c.staged).length;
  /* `git stash push` ignores untracked files unless `-u` is set, so only
   * tracked changes make the Stash button meaningful. */
  const hasTrackedChanges = (status?.changes ?? []).some((c) => c.status !== "??");

  const body = (() => {
    if (rootId === null) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center">
          <Icon name="Folder" className="size-5 text-muted-foreground" />
          <p className="text-xs text-muted-foreground">
            {loadingRoots ? "Loading workspaces…" : "No workspace selected."}
          </p>
          <p className="text-[10px] text-muted-foreground">
            Choose a project or thread workspace with a checkout above.
          </p>
        </div>
      );
    }
    if (status === null) {
      return (
        <div className="flex flex-1 items-center justify-center gap-2 p-6 text-center">
          <Icon name="Spinner" className="size-4 animate-spin text-muted-foreground" />
          <p className="text-[11px] text-muted-foreground">Loading git status…</p>
        </div>
      );
    }
    if (!isRepo) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center">
          <Icon name="FolderGit" className="size-5 text-muted-foreground" />
          <p className="text-xs text-muted-foreground">Not a git repository.</p>
          <p className="text-[10px] text-muted-foreground">
            {repos.length > 1
              ? "Pick a repository from the selector above."
              : "Choose a workspace that contains a git checkout."}
          </p>
        </div>
      );
    }
    if (tab === "graph" || tab === "history") {
      // Untracked files do not block a pick; edits to tracked ones do.
      const dirty = status.changes.some((change) => change.status !== "??");
      // Keyed by tab so the two readings never share one instance's state: they
      // are the same component, and the graph's loaded page would otherwise
      // stay on screen while the history page loads.
      return (
        <HistoryView
          key={tab}
          mode={tab === "graph" ? "graph" : "history"}
          rootId={rootId}
          repo={repo}
          refreshToken={historyToken}
          runAction={runAction}
          actionBusy={busy}
          viewMode={viewMode}
          dirty={dirty}
          onOpenDiff={openDiff}
          onFileHistory={openFileHistory}
        />
      );
    }
    if (tab === "stash") {
      return (
        <StashList
          rootId={rootId}
          repo={repo}
          runAction={runAction}
          actionBusy={busy}
          viewMode={viewMode}
          refreshToken={stashToken}
          hasChanges={hasTrackedChanges}
          branch={status.branch}
          onOpenDiff={openDiff}
        />
      );
    }
    if (tab === "file") {
      // Remount on a root or repo switch: the previous file path and its
      // commits belong to the old repository.
      return (
        <FileHistoryPanel
          key={`${rootId}:${repo}`}
          rootId={rootId}
          repo={repo}
          viewMode={viewMode}
          onOpenDiff={openDiff}
          targetPath={fileHistoryPath}
        />
      );
    }
    if (diffFile !== null) {
      return (
        <DiffView
          rootId={rootId}
          repo={repo}
          target={{ kind: "working", file: diffFile.file, staged: diffStaged, status: diffFile.status }}
          onBack={() => setDiffFile(null)}
        />
      );
    }
    return (
      <>
        <CommitBox
          message={message}
          onMessageChange={setMessage}
          hasStagedChanges={stagedCount > 0}
          hasWorkingChanges={status.changes.length > 0}
          stagedCount={stagedCount}
          isBusy={busy}
          isCommitting={committing}
          generating={generating}
          onGenerate={handleGenerateCommitMessage}
          onCommit={commitNow}
        />
        <ChangesList
          changes={status.changes}
          viewMode={viewMode}
          isBusy={busy}
          onOpenDiff={(change, staged) => {
            const target: DiffTarget = { kind: "working", file: change.file, staged, status: change.status };
            if (openDiff(target)) return;
            setDiffFile(change);
            setDiffStaged(staged);
          }}
          onStage={(file) => void runAction({ action: "stage", file })}
          onUnstage={(file) => void runAction({ action: "unstage", file })}
          onDiscard={(file) =>
            requestDiscard(`Discard changes in ${file}? This cannot be undone.`, file)
          }
          onStageAll={() => void runAction({ action: "stage_all" })}
          onUnstageAll={() => void runAction({ action: "unstage_all" })}
          onDiscardAll={requestDiscardAll}
          onFileHistory={openFileHistory}
        />
      </>
    );
  })();

  return createPortal(
    <aside
      {...portalScopeProps}
      className="fixed bottom-0 right-0 top-0 z-40 flex flex-col border-l border-sidebar-border bg-sidebar text-sidebar-foreground"
      style={{ display: railOpen ? "flex" : "none", width: compact ? "100vw" : `${railWidthPx}px` }}
      aria-label="Git"
    >
      {compact ? null : <RailResizeHandle />}

      <div className="flex h-[48px] shrink-0 items-center justify-between border-b border-sidebar-border pl-3 pr-1">
        <span className="truncate text-sm font-medium text-muted-foreground">Git</span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7 shrink-0 p-0"
          aria-label="Hide Git panel"
          title="Hide Git panel"
          onClick={() => writeStoredOpen(false)}
        >
          <Icon name="ChevronRight" className="size-4" />
        </Button>
      </div>

      {/* Workspace root selector */}
      <div className="flex shrink-0 items-center gap-1 border-b border-sidebar-border px-1.5 py-1">
        <SearchableSelect
          ariaLabel="Workspace folder"
          triggerTitle="Workspace folder whose repository this panel shows"
          value={selectedId}
          onValueChange={(id) => {
            setSelectedId(id);
            writePinnedRoot(id);
          }}
          placeholder="Choose a workspace folder"
          searchPlaceholder="Search workspaces…"
          listAriaLabel="Workspace folders"
          options={choices.map((choice) => ({
            value: choice.id,
            label: choice.label,
          }))}
        />
        <button
          type="button"
          aria-label="Refresh folder list"
          title="Refresh folder list"
          className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-state-hover"
          onClick={() => setRefreshCount((count) => count + 1)}
        >
          <Icon name="RotateCcw" className="size-3" />
        </button>
      </div>

      {/* Repository selector (nested repos) */}
      <div className="flex shrink-0 items-center gap-1 border-b border-sidebar-border px-1.5 py-1">
        <SearchableSelect
          ariaLabel="Repository"
          triggerTitle="Repository inside the workspace"
          value={repo}
          onValueChange={(value) => {
            setRepo(value);
            setDiffFile(null);
          }}
          placeholder={repos.length === 0 ? "No repositories" : "Choose a repository"}
          searchPlaceholder="Search repositories…"
          listAriaLabel="Repositories"
          options={repos.map((value) => ({
            value,
            label: value === "." ? `${chosen?.workspace.rootName ?? "."} (root)` : value,
          }))}
        />
        <button
          type="button"
          aria-label="Rescan repositories"
          title={reposPending ? "Scanning for repositories…" : "Rescan repositories"}
          className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-state-hover"
          onClick={() => {
            if (rootId === null) return;
            void rpc
              .call("listRepos", { rootId, rescan: true })
              .then((result) => {
                setRepos(result.repos);
                setReposPending(result.pending);
              })
              .catch(() => undefined);
          }}
        >
          <Icon name={reposPending ? "Spinner" : "FolderGit"} className="size-3" />
        </button>
      </div>

      {isRepo ? (
        <BranchToolbar
          branch={status?.branch ?? "main"}
          branches={status?.branches ?? ["main"]}
          remoteBranches={status?.remoteBranches ?? []}
          syncCount={status?.syncCount}
          isBusy={busy}
          onCheckout={(name) => void runAction({ action: "checkout", branch: name })}
          onRenameBranch={(name) => setRenameTarget(name)}
          onDeleteBranch={(name) => setDeleteTarget(name)}
          onCreateBranch={() => setBranchPrompt(true)}
          onSync={() => requestSyncAction("sync")}
          onPull={() => void runAction({ action: "pull" })}
          onPush={() => requestSyncAction("push")}
          viewMode={viewMode}
          onViewModeChange={(mode) => {
            setViewMode(mode);
            writeStoredViewMode(mode);
          }}
          onRefresh={() => setManualTick((tick) => tick + 1)}
        />
      ) : null}

      {isRepo ? (
        <div
          role="tablist"
          aria-label="Git views"
          className="flex shrink-0 items-center overflow-x-auto border-b border-sidebar-border px-1.5 py-1"
        >
          {RAIL_TABS.map(({ id, label, title }) => (
            <button
              key={id}
              type="button"
              id={`git-tab-${id}`}
              role="tab"
              aria-selected={tab === id}
              aria-controls="git-tabpanel"
              title={title}
              onClick={() => {
                setTab(id);
                setDiffFile(null);
                setFileHistoryPath(null);
              }}
              className={`shrink-0 whitespace-nowrap rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                tab === id
                  ? "bg-state-active text-foreground"
                  : "text-muted-foreground hover:bg-state-hover"
              }`}
            >
              {label}
              {id === "changes" && (status?.changes.length ?? 0) > 0 && status !== null ? (
                <span className="ml-1 text-[10px] text-muted-foreground">{status.changes.length}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}

      {rootError !== null ? (
        <p role="alert" className="px-2 py-2 text-[11px] text-destructive">
          {rootError}
        </p>
      ) : null}
      {error !== null ? (
        <div
          role="alert"
          aria-live="assertive"
          className="flex items-start justify-between gap-2 border-b border-sidebar-border bg-destructive/10 px-2 py-1.5"
        >
          <p className="min-w-0 text-[11px] text-destructive">{error}</p>
          <button
            type="button"
            aria-label="Dismiss error"
            title="Dismiss error"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            onClick={dismissError}
          >
            <Icon name="X" className="size-3" />
          </button>
        </div>
      ) : null}
      {loadingRoots && choices.length === 0 ? (
        <p aria-live="polite" className="px-2 py-2 text-[11px] text-muted-foreground">
          Loading workspaces…
        </p>
      ) : null}

      <div
        role={isRepo ? "tabpanel" : undefined}
        id={isRepo ? "git-tabpanel" : undefined}
        aria-labelledby={isRepo ? `git-tab-${tab}` : undefined}
        className="flex min-h-0 flex-1 flex-col"
      >
        {body}
      </div>

      {confirm !== null ? (
        <ConfirmDialog
          message={confirm.message}
          confirmLabel={confirm.confirmLabel}
          destructive={confirm.destructive}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const pending = confirm;
            setConfirm(null);
            void pending.run();
          }}
        />
      ) : null}

      {branchPrompt ? (
        <PromptDialog
          title="New branch"
          placeholder="feature/my-branch"
          confirmLabel="Create"
          busy={busy}
          onCancel={() => setBranchPrompt(false)}
          onConfirm={(branch) => {
            setBranchPrompt(false);
            void runAction({ action: "create_branch", branch });
          }}
        />
      ) : null}
      {renameTarget !== null ? (
        <PromptDialog
          key={`rename-${renameTarget}`}
          title="Rename branch"
          placeholder="feature/new-name"
          initialValue={renameTarget}
          confirmLabel="Rename"
          busy={busy}
          onCancel={() => setRenameTarget(null)}
          onConfirm={(newName) => {
            const target = renameTarget;
            setRenameTarget(null);
            void runAction({ action: "rename_branch", branch: target ?? "", newBranch: newName });
          }}
        />
      ) : null}
      {deleteTarget !== null ? (
        <ChoiceDialog
          message={`Delete branch '${deleteTarget}'?`}
          choices={[
            { label: "Safe delete", description: "refuses if not fully merged", value: "safe" },
            { label: "Force delete", description: "deletes regardless of merge status", value: "force", destructive: true },
          ]}
          onCancel={() => setDeleteTarget(null)}
          onChoose={(mode) => {
            const target = deleteTarget;
            setDeleteTarget(null);
            void runAction({
              action: "delete_branch",
              branch: target ?? "",
              force: mode === "force",
            });
          }}
        />
      ) : null}
    </aside>,
    document.body,
  );
}

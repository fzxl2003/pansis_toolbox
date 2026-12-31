export type SyncStrategy = 'merge' | 'rebase' | 'ff-only';
export type TabKey = 'changes' | 'branches' | 'files' | 'terminal';
export type BranchSectionKey = 'history' | 'refs' | 'remotes';

export type Repo = {
  id: string;
  serverId: string;
  serverName: string;
  repoPath: string;
  name: string;
  deployKeyId: string;
  defaultBranch: string;
  syncStrategy: SyncStrategy;
  createdAt: string;
  updatedAt: string;
};

export type Server = {
  id: string;
  name: string;
  host: string;
  port: number;
  sshUsername: string;
  authType: string;
};

export type StatusFile = {
  path: string;
  oldPath: string | null;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
};

export type RepoStatus = {
  branch: string;
  detached: boolean;
  upstream: string;
  ahead: number;
  behind: number;
  files: StatusFile[];
  clean: boolean;
  conflictedCount: number;
};

export type RebaseTodoItem = { sha: string; action: string; message: string };

export type RebasePlanState = {
  repoId: string;
  baseRef: string;
  headRef: string;
  originalHead: string;
  todo: RebaseTodoItem[];
  status: string;
  createdAt: string;
  updatedAt: string;
};

export type OperationState = {
  kind: 'none' | 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'commit-edit';
  inProgress: boolean;
  conflicts: StatusFile[];
  conflictCount: number;
  canContinue: boolean;
  rebasePlan?: RebasePlanState | null;
  commitEdit?: {
    branchName: string;
    selectedCommitSha: string;
    selectedCommitLabel: string;
    mode: string;
    newBranchName: string;
  };
  cherryPick?: {
    targetBranchName: string;
    anchorSha: string;
    mode: string;
    newBranchName: string;
    phase: 'pick' | 'replay' | string;
    squash: boolean;
    squashMode?: 'none' | 'include' | 'exclude';
    keepDescendants: boolean;
    selectedCount: number;
    pendingCount: number;
    handledCount: number;
    currentStep: number;
    currentCommitSha: string;
    descendantCount: number;
    resolvedConflictFiles?: string[];
    resolvedFileRanges?: Record<string, number[][]>;
    steps?: Array<{
      sha: string;
      shortSha: string;
      subject: string;
      author: string;
      date: string;
      phase: 'pick' | 'replay' | string;
      status: 'done' | 'pending' | 'conflict' | 'resolved' | string;
      resolvedConflictFiles?: string[];
      resolvedFileRanges?: Record<string, number[][]>;
    }>;
  };
};

export type CherryPickBranchOption = {
  name: string;
  fullRef: string;
  current: boolean;
  tipSha: string;
  upstream: string;
  isTip: boolean;
  descendantCount: number;
};

export type CherryPickContext = {
  commit: {
    sha: string;
    shortSha: string;
    author: string;
    authorEmail: string;
    date: string;
    parents: string[];
    subject: string;
    message: string;
  };
  label: string;
  parentSha: string;
  branches: CherryPickBranchOption[];
  defaultTargetRef: string;
  currentBranch: string;
  worktreeClean: boolean;
};

export type Remote = { name: string; fetchUrl: string; pushUrl: string };

export type CommitHead = {
  sha: string;
  shortSha: string;
  author: string;
  date: string;
  subject: string;
};

export type Overview = {
  repository: Repo;
  status: RepoStatus;
  operation: OperationState;
  head: CommitHead | null;
  remotes: Remote[];
  rebasePlan: RebasePlanState | null;
};

export type CommitItem = {
  sha: string;
  shortSha: string;
  author: string;
  authorEmail: string;
  date: string;
  parents: string[];
  refs: string[];
  subject: string;
  message: string;
};

export type CommitDetail = {
  sha: string;
  shortSha: string;
  author: string;
  authorEmail: string;
  date: string;
  parents: string[];
  refs: string[];
  message: string;
  files: Array<{
    status: string;
    path: string;
    oldPath?: string;
    additions?: number | null;
    deletions?: number | null;
  }>;
  additions?: number;
  deletions?: number;
  diff: string;
  diffTruncated: boolean;
};

export type Branch = {
  name: string;
  fullRef: string;
  remote: boolean;
  current: boolean;
  sha: string;
  fullSha: string;
  upstream: string;
  ahead: number;
  behind: number;
  date: string;
  subject: string;
};

export type Tag = { name: string; sha: string; date: string; subject: string };
export type StashItem = { index: number; ref: string; date: string; message: string };
export type LogItem = {
  id: string;
  repoId: string;
  operation: string;
  status: string;
  summary: string;
  startedAt: string;
  finishedAt: string | null;
};
export type TreeEntry = { name: string; path: string; type: 'dir' | 'file'; size: number | null };
export type FileView = {
  ref: string;
  path: string;
  size: number;
  binary: boolean;
  editable: boolean;
  content: string;
  truncated: boolean;
};
export type RebaseCommit = {
  sha: string;
  shortSha: string;
  author: string;
  date: string;
  subject: string;
};
export type RebasePlan = {
  baseRef: string;
  headRef: string;
  baseSha: string;
  headSha: string;
  commits: RebaseCommit[];
};
export type Notice = { kind: 'success' | 'error'; text: string };
export type OperationResult = {
  status?: string;
  operation?: OperationState;
  output?: string;
  rebasePlan?: RebasePlanState | null;
};

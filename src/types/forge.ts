import type { IncomingHttpHeaders } from 'node:http';
import type { Json, NormalizedEvent } from '../types.ts';
import type { NormalizeOptions, RiskDiff } from './contracts.ts';

/**
 * The forges ForgeHands can talk to. Each has its own implementation of `Forge` (Gitea shares Forgejo's). `github` is a full forge
 * (docs/adr/github-forge.md): it is routable like the others, and its implementation lives in src/forge/github/.
 */
export type ForgeKind = 'forgejo' | 'gitea' | 'gitlab' | 'github';

/** One forge server as the release and webhook paths use it: its name, kind, address, token and webhook secret (see forge/instances.ts). */
export type ForgeEndpoint = { name: string; kind: ForgeKind; url: string; token: string; webhookSecret: string };

// The shapes below are what the core reads. A forge whose API looks different maps its answers into them (a GitLab merge request into a
// PullRequest, a pipeline into a CommitStatus), so that the dispatcher and the merger never branch on the forge.

export interface Label {
  id: number | string;
  name: string;
}

export interface PullRequest {
  number: number;
  title: string;
  body?: string;
  state: string;
  merged: boolean;
  /** `false` only when the forge knows of a conflict; undefined when it does not say. */
  mergeable?: boolean;
  merge_base?: string;
  merged_at?: string | null;
  /** The commit a merge made on the default branch (Forgejo and Gitea report it once the pull request is merged). */
  merge_commit_sha?: string | null;
  /** Who merged it (Forgejo and Gitea answer it on a single pull request, not in a list). */
  merged_by?: { login?: string } | null;
  updated_at: string;
  html_url?: string | null;
  user?: { login?: string; username?: string };
  head: { ref: string; sha: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
  labels?: Label[];
}

export interface Issue {
  number: number;
  title?: string;
  body?: string;
  state: string;
  html_url?: string | null;
  comments?: number;
  labels?: Label[];
  /** ISO time of creation, when the forge gives it (Forgejo does). */
  created_at?: string;
  /** ISO time of the close, when the forge gives it (Forgejo does); null while open. */
  closed_at?: string | null;
  /** Set when the "issue" is a pull request. */
  pull_request?: unknown;
  /**
   * Repository of a linked issue (dependencies only). Absent: a local shape that never carried an identity (the target is in the source
   * repository). Non-empty: lower case `owner/repo` as the forge reported it (trimmed, lower-cased, not otherwise validated). Empty string:
   * the forge sent an identity that is unusable (not an object, `full_name` missing or not a string, blank); it never reads as local.
   */
  dependencyRepository?: string;
}

export interface Comment {
  id?: number;
  html_url?: string;
  created_at: string;
  body: string;
  user?: { login?: string };
}

/**
 * The combined status of a commit: `state` is success, pending, failure or error; `total_count` is how many checks report. `statuses` names
 * them when the forge says (Forgejo: `context` is the workflow and job, `status` the state of that check).
 */
export interface CommitStatus {
  state: string;
  total_count: number;
  sha?: string;
  statuses?: {
    context?: string;
    status?: string;
    state?: string;
    description?: string;
    creator?: { login?: string };
  }[];
}

export interface ChangedFile {
  filename: string;
  previous_filename?: string;
}

export interface Compare {
  total_commits?: number;
  files?: ChangedFile[];
}

export interface Review {
  id: number | string;
  state: string;
  body?: string;
  commit_id?: string;
  user?: { login?: string };
  submitted_at?: string;
  /** Forgejo: the review was dismissed, is stale (a push came after it), or counts for the branch protection (the reviewer may approve). */
  dismissed?: boolean;
  stale?: boolean;
  official?: boolean;
}

export interface ReleaseProposalTrigger {
  issue: number;
  commentId: number;
  author: string;
  createdAt: number;
}

/** What a submitted review says. */
export type ReviewVerdict = 'approve' | 'request_changes' | 'comment';

/**
 * What a bare number refers to. Forgejo numbers issues and pull requests together, so for it the two are one resource; GitLab numbers
 * issues and merge requests apart (iid), so a comment or label call has to say which one it means. The default is the pull request.
 */
export type Subject = 'issue' | 'pull';

/** One label change of an issue or pull request, as the forge recorded it: `id` grows with time on every forge ForgeHands supports. */
export interface LabelEvent {
  id: number;
  action: 'add' | 'remove';
  label: string;
  /** The forge login that made the change; null when the forge does not say. */
  actor: string | null;
  /** When the change was made, epoch milliseconds. */
  at: number;
}

export interface ListPullsOptions {
  state: 'open' | 'closed' | 'all';
  limit: number;
  sort?: 'recentupdate' /** 1-based page of the list (Forgejo, Gitea). */;
  page?: number;
}

export interface MergeOptions {
  /** One of MERGE_METHOD: merge, squash, rebase, rebase-merge, fast-forward-only. */
  method: string;
  /** The merge only happens when the head of the pull request still is this commit. */
  headSha: string;
  deleteBranch: boolean;
}

export type UpdateBranchResult = 'updated' | 'conflict';

/** A file at a ref: `content` is base64 as the forge sends it, `sha` the id of the blob. */
export interface FileAt {
  sha: string;
  content: string;
}

/**
 * A commit that writes one file of a branch. Without `sha` the file is created; with it (the blob id now) the file is updated. `content` is base64.
 * With `newBranch` the commit creates that branch from `branch` in the same request, and the write refuses an existing branch.
 */
export interface FileWrite {
  message: string;
  branch: string;
  content: string;
  sha?: string;
  newBranch?: string;
}

/** A commit that deletes one file of a branch (`sha` is the blob id now). */
export interface FileDelete {
  message: string;
  branch: string;
  sha: string;
}

/**
 * The API paths an agent calls itself (the prompts tell it where to read and write). Each method returns the full URL as the agent has
 * to write it, with the base taken from the agent's secrets, so the prompts contain no forge specific path.
 */
export interface AgentApi {
  /** What the forge is called in a prompt ("Forgejo"). */
  name: string;
  /** The secrets the agent gets (AGENT_SECRETS), as a phrase: "the FORGEJO_TOKEN and FORGEJO_URL secrets". */
  secrets: string;
  /** Where the repository keeps its CI workflow files, as a phrase for the fix prompt. */
  workflows: string;
  issue(number: number | string): string;
  issueComments(number: number | string): string;
  /** Comments and labels of a pull request: the same resource as an issue's on Forgejo, a different one on GitLab (own numbering). */
  pullComments(number: number | string): string;
  pull(number: number | string): string;
  pullDiff(number: number | string): string;
  pullReviews(number: number | string): string;
  /** How an agent submits a native review of a commit, as a phrase for the review prompt; absent: POST to `pullReviews` with an event, commit_id and body. */
  reviewPost?(number: number | string, sha: string): string;
  /** All pull requests of the repository, any state. */
  pulls(): string;
  labels(): string;
  issueLabels(number: number | string): string;
  pullLabels(number: number | string): string;
  /** One label on an issue or pull request, by the id `labels()` gave. */
  issueLabel(number: number | string, id: string): string;
  pullLabel(number: number | string, id: string): string;
  /** The body an agent sends to add labels to an issue or pull request, as JSON text, and the HTTP method it sends it with. */
  addLabelsBody: string;
  addLabelsMethod: string;
  /** The HTTP method that takes a label off (to the URL `issueLabel` / `pullLabel` gave). */
  removeLabelMethod: string;
  /** The issues of the repository: GET with a query (state, labels) lists them, POST creates one. Absent where the agent cannot create issues. */
  issues?(): string;
  /** The body that creates an issue (title, body, labels), as JSON text: the label is named the way the forge takes it (an id or a name). */
  issueCreateBody?: string;
  /** The URL that makes issue `number` depend on another issue (POST, with dependencyBody). Absent where the forge has no such dependency API. */
  dependencyAdd?(number: number | string): string;
  /** The body of that POST: the issue it depends on as `index` (the same repository), as JSON text. */
  dependencyBody?: string;
  /** The body that closes an issue, as JSON text, and the HTTP method it goes with. */
  closeBody: string;
  closeMethod: string;
}

/**
 * Everything the core needs from a forge: webhooks in, operations out. One implementation per API family (Forgejo now; Gitea is a
 * variant of it, GitLab its own). The dry run gate and the API error metrics sit below it, in the transport every call passes through,
 * so an implementation cannot write around them. Operations are scoped to a repository by its full name ("owner/name"); a number is
 * the number of an issue or pull request (GitLab: the iid; see `Subject` where it matters).
 */
export interface Forge {
  readonly kind: ForgeKind;
  /** The API paths of this forge for the agent prompts. */
  agent(repository: string): AgentApi;

  // Webhooks in
  /** The path the forge posts its webhooks to. */
  readonly webhookPath: string;
  /** Does the delivery carry a valid signature or token for the secret? */
  verifyWebhook(secret: string, raw: Buffer, headers: IncomingHttpHeaders): boolean;
  /** The event name of the delivery (a header). */
  eventName(headers: IncomingHttpHeaders): unknown;
  /** An id that is the same when the forge redelivers. */
  deliveryId(headers: IncomingHttpHeaders, raw: Buffer, event: unknown): string;
  /** The delivery as a normalized event, or null when it is of no interest. */
  normalizeEvent(
    event: unknown,
    payload: Json,
    allowedRepos: Set<string>,
    labels: string[],
    options: NormalizeOptions,
  ): NormalizedEvent | null;

  // Pull requests
  getPull(repository: string, number: number): Promise<PullRequest>;
  listPulls(repository: string, options: ListPullsOptions): Promise<PullRequest[]>;
  /** One page (1-based) of the files a pull request changes; without a page the first `limit` files. */
  pullFiles(repository: string, number: number, limit: number, page?: number): Promise<ChangedFile[]>;
  /** The files that changed between two commits. */
  compare(repository: string, base: string, head: string): Promise<Compare>;
  /**
   * The subject (first line) of every commit of a pull request, in the order the forge lists them. Complete or it throws: a partial list
   * must never look like a complete one. Absent where the forge does not list them.
   */
  pullCommitSubjects?(repository: string, number: number): Promise<string[]>;
  /** The changed-file diff of a pull request; absent where the provider cannot prove completeness. */
  riskDiff?(repository: string, number: number, head: string): Promise<RiskDiff>;
  /** Rebase the branch of a pull request onto its base. `conflict` when it does not apply cleanly. Other failures throw. */
  updateBranch(repository: string, number: number): Promise<UpdateBranchResult>;
  /** Merge; throws when the forge refuses (head moved, conflict, checks missing). */
  mergePull(repository: string, number: number, options: MergeOptions): Promise<void>;
  /** Is this title marked as work in progress (which the forge refuses to merge)? */
  isWip(title: string): boolean;
  /** The title without the work in progress marker. */
  stripWip(title: string): string;
  /** Close a pull request without merging; its branch stays. */
  closePull(repository: string, number: number): Promise<void>;
  setPullTitle(repository: string, number: number, title: string): Promise<void>;
  /** Native reviews of a pull request (ForgeHands reads the verdict comment today; this is for reviews as the verdict). */
  listReviews(repository: string, number: number): Promise<Review[]>;
  /** The inline comments of one review. */
  listReviewComments(repository: string, number: number, reviewId: Review['id']): Promise<Comment[]>;
  /** Submit a review as the ForgeHands user, optionally pinned to a commit. */
  submitReview(
    repository: string,
    number: number,
    verdict: ReviewVerdict,
    body: string,
    commitSha?: string,
  ): Promise<void>;

  // Commits and branches
  commitStatus(repository: string, sha: string): Promise<CommitStatus>;
  /** Named risk evidence only; absent where the provider cannot establish whole-list completeness. */
  riskCommitStatus?(repository: string, sha: string): Promise<CommitStatus | null>;
  /** The creation time of a commit (ISO text), or null when the forge does not say. */
  commitTime(repository: string, sha: string): Promise<string | null>;
  /**
   * The parents of a commit (the first one is the branch it was merged into). Absent where ForgeHands cannot tell: a red default branch then
   * cannot be compared with the commit before the merge (see Dispatcher.preExistingFailure). Throws when the forge cannot say.
   */
  commitParents?(repository: string, sha: string): Promise<string[]>;
  /** Starts a rerun of a finished action run (its id from the run event). Absent where the forge cannot rerun a run. */
  rerunRun?(repository: string, runId: number | string): Promise<void>;
  /** The status of an action run (Forgejo: success, failure, running, waiting, ...), or null when the forge does not say. Absent where unknown. */
  runStatus?(repository: string, runId: number | string): Promise<string | null>;
  /**
   * Does the repository have workflow files (a CI that can run) at this commit? Throws when the forge cannot say. Absent on a forge where
   * ForgeHands cannot tell: there a pull request is only ever reviewed after a CI run (REVIEW_WITHOUT_CI has no effect).
   */
  hasWorkflows?(repository: string, sha: string): Promise<boolean>;
  /**
   * Does a file exist at this ref (the default branch when absent)? Throws when the forge cannot say. Absent where ForgeHands cannot read
   * files: the ticket pre-flight then does not check that the files of a ticket exist (see src/agent/preflight.ts).
   */
  fileExists?(repository: string, path: string, ref?: string): Promise<boolean>;
  /** The login (lower case) of the user the forge token belongs to, the agent. Absent where ForgeHands cannot tell; throws when the forge cannot say. */
  agentLogin?(): Promise<string | null>;
  /** The sha of the tip of a branch, or null. */
  branchTip(repository: string, branch: string): Promise<string | null>;

  // Issues
  getIssue(repository: string, number: number): Promise<Issue>;
  listIssues?(
    repository: string,
    options: { state: 'open' | 'closed' | 'all'; limit: number; page: number },
  ): Promise<Issue[]>;
  closeIssue(repository: string, number: number): Promise<void>;
  /** Replaces the body (GitLab: description) of an issue; no other field is sent. */
  updateIssueBody(repository: string, number: number, body: string): Promise<void>;
  /** Opens a closed issue again (REVERT_RETRIES). */
  reopenIssue(repository: string, number: number): Promise<void>;
  /** Issues `number` depends on. */
  dependencies(repository: string, number: number, pagination?: { page: number; limit: number }): Promise<Issue[]>;
  /** Strict release snapshots: reject malformed, inaccessible and incomplete evidence instead of treating it as empty. */
  readVerifiedReleaseRange?(
    repository: string,
    baselineTag: string,
  ): Promise<{
    baselineTag: string;
    baseline: string;
    source: string;
    changes: readonly { sha: string; subject: string }[];
  } | null>;
  getReleaseIssue?(repository: string, number: number): Promise<Issue>;
  releaseDependencies?(repository: string, number: number): Promise<readonly { state: 'open' | 'closed' }[]>;
  /** Issues that depend on `number`. */
  blocks(repository: string, number: number): Promise<Issue[]>;
  /** Makes issue `number` wait for `dependsOn`. */
  addDependency(repository: string, number: number, dependsOn: number): Promise<void>;
  /** Open issues of the repository that carry this label (the epic sweep finds epics the ledger does not know). Absent where the forge has no such list. */
  issuesWithLabel?(repository: string, label: string, limit: number): Promise<Issue[]>;
  /**
   * One page (1-based, `limit` rows) of the labels the repository has, as the forge sends them: the caller checks the shape. Absent where
   * ForgeHands cannot list labels; the queue priority path then refuses to act on a label it cannot find.
   */
  labelInventoryPage?(repository: string, page: number, limit: number): Promise<unknown>;

  // Comments and labels (issues and pull requests alike)
  listComments(repository: string, number: number, limit: number, on?: Subject, page?: number): Promise<Comment[]>;
  /** One page (1-based, at most 50) of issue `number`'s comments, in the forge's order; `hasMore` is true when later comments exist. */
  listIssueCommentPage?(
    repository: string,
    number: number,
    limit: number,
    page: number,
  ): Promise<{ comments: Comment[]; hasMore: boolean }>;
  /** One page (1-based, at most 50) of the discussion of an issue or a pull request, read as that kind; `hasMore` is true when later comments exist. */
  listDiscussionPage?(
    repository: string,
    number: number,
    on: Subject,
    limit: number,
    page: number,
  ): Promise<{ comments: Comment[]; hasMore: boolean }>;
  addComment(repository: string, number: number, body: string, on?: Subject): Promise<void>;
  /** The label of the repository with this name, created with this colour when it does not exist. */
  findOrCreateLabel(repository: string, name: string, color: string): Promise<Label>;
  labelsOf(repository: string, number: number, on?: Subject): Promise<Label[]>;
  addLabels(repository: string, number: number, labels: Label[], on?: Subject): Promise<void>;
  removeLabel(repository: string, number: number, label: Label, on?: Subject): Promise<void>;
  /**
   * Every label change of the subject, oldest first, read through all pages. Null when the forge's answer is incomplete or malformed:
   * the caller must then decide nothing from it. Absent where the forge keeps no label history.
   */
  labelEvents?(repository: string, number: number, on: Subject): Promise<LabelEvent[] | null>;

  /** Every tag name of the repository, in the order the forge lists them. */
  listTags(repository: string): Promise<string[]>;
  /** The repository's default branch and, when the forge sends it, its full name (lower case `owner/name`). Absent where the forge cannot say. */
  getRepository?(repository: string): Promise<{ full_name?: string; default_branch: string }>;
  /** The number of the open milestone named `version`, created when it is missing. Throws unless the forge reads back the exact milestone. Absent where the forge has no milestones: the release plan does not run there. */
  ensureMilestone?(repository: string, version: string): Promise<number>;
  /** Creates an open issue in a milestone and reads it back; resolves to its number. Absent where the forge has no milestones. */
  createMilestonedIssue?(repository: string, title: string, body: string, milestone: number): Promise<number>;
  dispatchReleaseProposal?(repository: string, branch: string, trigger: ReleaseProposalTrigger): Promise<void>;
  /** Used by recurring findings and epic gap filing. A forge without it cannot file tickets. */
  createIssue?(repository: string, title: string, body: string): Promise<Issue>;
  /** The file at a ref, or null when the ref has no such file. */
  readFile?(repository: string, path: string, ref: string): Promise<FileAt | null>;
  /** Read-only, pinned to a full commit; null when missing, inaccessible or unsuitable. */
  readKnowledgeFile?(repository: string, path: string, commit: string, maxBytes: number): Promise<string | null>;
  /** Resolves to the id of the commit the write made (null when the forge did not name one). */
  writeFile?(repository: string, path: string, change: FileWrite): Promise<string | null>;
  /** Resolves to the id of the commit the deletion made (null when the forge did not name one). */
  deleteFile?(repository: string, path: string, change: FileDelete): Promise<string | null>;
  /** One action run of the repository as the forge sends it, or null when it does not have the run. Hotfix stage and approval checks read it. Absent where the forge has no action runs. */
  actionRun?(repository: string, runId: string): Promise<Json | null>;
  /** The jobs of one action run as the forge sends them, or null when it does not have the run. */
  actionRunJobs?(repository: string, runId: string): Promise<Json | null>;
  /** The release of a tag as the forge sends it, or null when there is none. Throws on any other failure. */
  releaseByTag?(repository: string, tag: string): Promise<Json | null>;
  /** Every pull request (any state) whose head is this branch. Complete or it throws: a partial list must never look like an empty one. */
  pullsByHead?(repository: string, head: string): Promise<Json[]>;
  /** Deletes a branch. 'gone' when it did not exist any more. Absent where the forge cannot; then branch cleanup (BRANCH_CLEANUP_MINUTES) does nothing. */
  removeBranch?(repository: string, branch: string): Promise<'deleted' | 'gone'>;
  /** Pushes the repository's push mirrors now, so that a deletion reaches them (a mirror otherwise pushes on a commit or its interval). Absent where the forge has none. */
  syncMirrors?(repository: string): Promise<void>;
  /** Opens a draft pull request from `head` into `base`. Throws when the forge refuses. */
  createPull?(repository: string, input: { head: string; base: string; title: string; body: string }): Promise<void>;
  /** The commit a tag points at, or null when the tag does not exist. Throws on any other failure. */
  tagCommit?(repository: string, tag: string): Promise<string | null>;
  /** Creates a lightweight tag at a full commit id. Throws when the forge refuses; the caller reads the tag back to confirm it. */
  createTag?(repository: string, tag: string, commitSha: string): Promise<void>;
  /** Publishes a release for a tag at a commit (not a draft). Throws when the forge refuses; the caller reads the release back to confirm it. */
  createRelease?(
    repository: string,
    input: { tag: string; commitSha: string; name: string; body: string; prerelease: boolean },
  ): Promise<void>;
  /** Starts a workflow file of the repository on a ref with inputs. Resolves to the forge's answer (the run it names), or null when it names none. Never retried: an unknown answer is reported, not resent. */
  dispatchWorkflow?(repository: string, workflow: string, ref: string, inputs: Json): Promise<Json | null>;
  /** One page of the commit statuses of a commit; the caller verifies the total and the page. */
  commitStatusPage?(repository: string, sha: string, page: number, limit: number): Promise<PagedRead>;
  /** The action runs of one workflow, pushed to one ref at one commit; the caller verifies the run it names. */
  actionRunsOf?(
    repository: string,
    query: { ref: string; headSha: string; workflowId: string; limit: number },
  ): Promise<PagedRead>;
  /** The jobs of one action run, as the forge lists them. `attempt` names the run attempt where the forge keeps attempts (GitHub). */
  actionRunJobList?(repository: string, runId: string, attempt?: number): Promise<PagedRead>;
  /** The deploy key with this id, as the forge sends it (its read-only flag and fingerprint are checked by the caller). */
  deployKey?(repository: string, keyId: number): Promise<Json | null>;
}

/** A read of a forge list: the body, the total the forge counts for the list (header, or null) and whether a later page exists. */
export interface PagedRead {
  body: Json;
  total: string | null;
  next: boolean;
}

/**
 * One call to the forge's API: the lowest layer, where DRY_RUN stops writes and API errors are counted.
 * The optional `maxBytes` is signature-only for now. Do not rely on it as a response size
 * limit until the relevant forge adapter implements and tests enforcement.
 */
export type Transport = (
  repository: string,
  method: string,
  path: string,
  body?: unknown,
  maxBytes?: number,
  readPaging?: (paging: { total: string | null; next: boolean }) => void,
) => Promise<Json>;

/**
 * What the core may ask of a forge instead of asking its name. It needs no connection, only the kind of forge (see forgeTraits in
 * forge/traits.ts), so a prompt, a link or a gate can use it without a `Forge`. The ledger keeps `event.source` as it was written ('forgejo'
 * for a Forgejo or Gitea event), so there is no migration.
 */
export interface ForgeTraits {
  kind: ForgeKind;
  /** The path segment between a repository and an issue or pull request number in the forge's web address ("/pulls/", "/-/merge_requests/"). */
  webSegment(type: 'issue' | 'pr'): string;
  /** The address `git clone` takes for a repository, given the forge's base address. */
  cloneUrl(baseUrl: string, repository: string): string;
  /** The AGENT_SECRETS name under which a conversation gets the forge token (the name predates other forges and stays). */
  tokenSecret: string;
  /** The files a run changed on its branch can be read against the base, for the scope of a ticket (baseline before the run, check after). */
  scopeBaseline: boolean;
  /** A run's hand-back of a scope request can be detected completely (the discussion of the ticket and its pull request are read in full). */
  scopeHandback: boolean;
  /** The planner's answer on a ticket can be completed from the forge: the issues it created are read back and linked. */
  plannerCompletion: boolean;
}

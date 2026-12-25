import { isUtf8 } from "node:buffer"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, extname, join, normalize } from "node:path"

export type LocalRepositoryMetadata = {
  archived?: boolean
  createdAt: string
  defaultBranch: string
  description: string | null
  fork?: boolean
  forkedFrom?: { owner: string; name: string } | null
  homepage?: string | null
  name: string
  owner: string
  private?: boolean
  size?: number
  starredBy?: string[]
  topics?: string[]
  updatedAt: string
}

export type LocalRepositoryHandle = LocalRepositoryMetadata & {
  barePath: string
  clonePath: string
  commitAll: (message: string) => void
  workTreePath: string
}

export type LocalRepositoryContent = {
  content?: string
  encoding?: "base64" | "utf-8"
  name: string
  path: string
  sha: string
  size: number
  type: "dir" | "file"
}

export type LocalReleaseAsset = {
  contentType: string
  downloadUrl: string
  name: string
  size: number
}

export type LocalRepositoryRelease = {
  assets: LocalReleaseAsset[]
  body: string | null
  createdAt: string
  name: string | null
  owner: string
  repo: string
  tagName: string
}

const DEFAULT_BRANCH = "main"
const GIT_AUTHOR = "Adrian"
const GIT_EMAIL = "adrian@selfhost.local"

function gitOutput(args: string[], cwd?: string, env?: Record<string, string>, input?: string) {
  return execFileSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: GIT_EMAIL,
      GIT_AUTHOR_NAME: GIT_AUTHOR,
      GIT_COMMITTER_EMAIL: GIT_EMAIL,
      GIT_COMMITTER_NAME: GIT_AUTHOR,
      ...env,
    },
  })
}

function runGit(args: string[], cwd?: string, env?: Record<string, string>) {
  return gitOutput(args, cwd, env).trim()
}

// Other content cannot survive being shown and saved as text.
function isTextBlob(cwd: string, sha: string) {
  const blob = execFileSync("git", ["cat-file", "blob", sha], { cwd, maxBuffer: Infinity })
  return isUtf8(blob) && !blob.includes(0)
}

function refExists(cwd: string, ref: string) {
  try {
    execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    return true
  } catch {
    return false
  }
}

// Accepts the exact name of a branch only, not other revision syntax.
function branchExists(cwd: string, branch: string) {
  try {
    execFileSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd, stdio: "ignore" })
    return !branch.startsWith("-")
  } catch {
    return false
  }
}

let _dataDirWarned = false

export function getDataDir() {
  const dir = process.env.ADRIAN_DATA_DIR || join(process.cwd(), "..", ".adrian-data")
  if (!process.env.ADRIAN_DATA_DIR && !_dataDirWarned) {
    _dataDirWarned = true
    console.warn(`[adrian] ADRIAN_DATA_DIR not set. Data directory: ${dir}`)
    console.warn("[adrian] Set ADRIAN_DATA_DIR to a path outside your project to ensure data survives git operations and container rebuilds.")
  }
  return dir
}

function getReposDir() {
  return join(getDataDir(), "repos")
}

function getWorktreesDir() {
  return join(getDataDir(), "worktrees")
}

function getDbPath() {
  return join(getDataDir(), "repositories.json")
}

function getReleasesDir() {
  return join(getDataDir(), "releases")
}

function getRepositoryReleaseDir(owner: string, name: string) {
  return join(getReleasesDir(), normalizeOwner(owner), normalizeRepositoryName(name))
}

function getRepositoryReleasesPath(owner: string, name: string) {
  return join(getRepositoryReleaseDir(owner, name), "releases.json")
}

export function ensureLocalGitStorage() {
  mkdirSync(getReposDir(), { recursive: true })
  mkdirSync(getWorktreesDir(), { recursive: true })
  if (!existsSync(getDbPath())) writeFileSync(getDbPath(), "[]\n")
}

function readMetadata(): LocalRepositoryMetadata[] {
  ensureLocalGitStorage()
  const raw = JSON.parse(readFileSync(getDbPath(), "utf8")) as Array<Partial<LocalRepositoryMetadata>>
  return raw.map((repo) => ({
    archived: repo.archived ?? false,
    createdAt: repo.createdAt ?? new Date(0).toISOString(),
    defaultBranch: repo.defaultBranch ?? DEFAULT_BRANCH,
    description: repo.description ?? null,
    homepage: repo.homepage ?? null,
    name: repo.name ?? "repo",
    owner: repo.owner ?? "eshayat",
    private: repo.private ?? false,
    size: repo.size ?? 0,
    starredBy: repo.starredBy ?? [],
    topics: repo.topics ?? [],
    updatedAt: repo.updatedAt ?? repo.createdAt ?? new Date(0).toISOString(),
  }))
}

function writeMetadata(repositories: LocalRepositoryMetadata[]) {
  ensureLocalGitStorage()
  writeFileSync(getDbPath(), `${JSON.stringify(repositories, null, 2)}\n`)
}

export function validateUsername(username: string) {
  const normalized = username.trim()
  if (!normalized) return { ok: false, error: "Username is required" }
  if (normalized === ".git" || normalized.endsWith(".git")) {
    return { ok: false, error: "Usernames should omit the .git suffix" }
  }
  if (normalized.startsWith(".") || normalized.includes("..")) {
    return { ok: false, error: "Usernames cannot be hidden or contain .." }
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(normalized)) {
    return { ok: false, error: "Use 1-39 letters, numbers, or dashes" }
  }
  return { ok: true as const }
}

export function validateRepositoryName(name: string) {
  const normalized = name.trim()
  if (!normalized) return { ok: false, error: "Repository name is required" }
  if (normalized === ".git" || normalized.endsWith(".git")) {
    return { ok: false, error: "Repository names should omit the .git suffix" }
  }
  if (normalized.startsWith(".") || normalized.includes("..")) {
    return { ok: false, error: "Repository names cannot be hidden or contain .." }
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(normalized)) {
    return { ok: false, error: "Use 1-100 letters, numbers, dots, underscores, or dashes" }
  }
  return { ok: true as const }
}

export function normalizeOwner(owner: string) {
  return owner.trim().toLowerCase()
}

export function normalizeRepositoryName(name: string) {
  return name.trim().replace(/\.git$/, "")
}

export function getRepositoryClonePath(owner: string, name: string) {
  return `/${normalizeOwner(owner)}/${normalizeRepositoryName(name)}.git`
}

export function getRepositoryPaths(owner: string, name: string) {
  const normalizedOwner = normalizeOwner(owner)
  const normalized = normalizeRepositoryName(name)
  return {
    barePath: join(getReposDir(), normalizedOwner, `${normalized}.git`),
    clonePath: getRepositoryClonePath(normalizedOwner, normalized),
    workTreePath: join(getWorktreesDir(), normalizedOwner, normalized),
  }
}

function toHandle(metadata: LocalRepositoryMetadata): LocalRepositoryHandle {
  const paths = getRepositoryPaths(metadata.owner, metadata.name)
  return {
    ...metadata,
    ...paths,
    commitAll(message: string) {
      commitRepositoryChanges(metadata.owner, metadata.name, message)
    },
  }
}

// Owner and name become file paths, so stored entries are checked as well.
function hasSafeNames({ name, owner }: LocalRepositoryMetadata) {
  return (
    typeof name === "string" &&
    typeof owner === "string" &&
    validateUsername(owner).ok &&
    validateRepositoryName(name).ok
  )
}

export function listLocalRepositories() {
  return readMetadata().filter(hasSafeNames).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export function listRepositoriesForOwner(owner: string) {
  const normalizedOwner = normalizeOwner(owner)
  return listLocalRepositories().filter((repo) => repo.owner === normalizedOwner)
}

export function isLocalRepositoryStarredByUser(owner: string, name: string, username: string) {
  const repo = getLocalRepository(owner, name)
  return Boolean(repo?.starredBy?.includes(normalizeOwner(username)))
}

export function starLocalRepositoryForUser(owner: string, name: string, username: string) {
  const normalizedUsername = normalizeOwner(username)
  return updateRepoMetadata(owner, name, (repo) => ({
    ...repo,
    starredBy: Array.from(new Set([...(repo.starredBy ?? []), normalizedUsername])),
  }))
}

export function unstarLocalRepositoryForUser(owner: string, name: string, username: string) {
  const normalizedUsername = normalizeOwner(username)
  return updateRepoMetadata(owner, name, (repo) => ({
    ...repo,
    starredBy: (repo.starredBy ?? []).filter((starredUser) => starredUser !== normalizedUsername),
  }))
}

export function getLocalRepository(owner: string, name: string) {
  const normalizedOwner = normalizeOwner(owner)
  const normalized = normalizeRepositoryName(name)
  const metadata = readMetadata().find(
    (repo) => repo.owner === normalizedOwner && repo.name === normalized && hasSafeNames(repo)
  )
  return metadata ? toHandle(metadata) : null
}

function updateRepoMetadata(owner: string, name: string, updater: (repo: LocalRepositoryMetadata) => LocalRepositoryMetadata) {
  const normalizedOwner = normalizeOwner(owner)
  const normalized = normalizeRepositoryName(name)
  let updated: LocalRepositoryMetadata | null = null
  writeMetadata(readMetadata().map((repo) => {
    if (repo.owner !== normalizedOwner || repo.name !== normalized) return repo
    updated = updater(repo)
    return updated
  }))
  if (!updated) throw new Error("Repository not found")
  return toHandle(updated)
}

export class InvalidRepositoryInputError extends Error {}

// Files without an entry can belong to another repository, for example one
// renamed by an older version. A new repository must not take them over.
function assertRepositoryNameIsFree(owner: string, name: string) {
  const { barePath, workTreePath } = getRepositoryPaths(owner, name)
  if (getLocalRepository(owner, name) || existsSync(barePath) || existsSync(workTreePath)) {
    throw new InvalidRepositoryInputError("A repository with this name already exists")
  }
}

// A failed setup must not leave files that keep the name in use.
function setUpRepositoryFiles(owner: string, name: string, setUp: () => void) {
  // Older versions kept the releases of deleted repositories.
  removeRepositoryFiles(owner, name)
  try {
    setUp()
  } catch (error) {
    removeRepositoryFiles(owner, name)
    throw error
  }
}

function removeRepositoryFiles(owner: string, name: string) {
  const { barePath, workTreePath } = getRepositoryPaths(owner, name)
  for (const path of [workTreePath, barePath, getRepositoryReleaseDir(owner, name)]) {
    rmSync(path, { force: true, recursive: true })
  }
}

export function createLocalRepository({
  autoInit = true,
  description = null,
  homepage = null,
  name,
  owner,
  private: isPrivate = false,
}: {
  autoInit?: boolean
  description?: string | null
  homepage?: string | null
  name: string
  owner: string
  private?: boolean
}) {
  const normalizedOwner = normalizeOwner(owner)
  const normalized = normalizeRepositoryName(name)
  const ownerValidation = validateUsername(normalizedOwner)
  if (!ownerValidation.ok) throw new InvalidRepositoryInputError(ownerValidation.error)
  const validation = validateRepositoryName(normalized)
  if (!validation.ok) throw new InvalidRepositoryInputError(validation.error)
  assertRepositoryNameIsFree(normalizedOwner, normalized)

  ensureLocalGitStorage()
  const now = new Date().toISOString()
  const paths = getRepositoryPaths(normalizedOwner, normalized)
  setUpRepositoryFiles(normalizedOwner, normalized, () => {
    mkdirSync(paths.workTreePath, { recursive: true })
    mkdirSync(paths.barePath, { recursive: true })

    runGit(["init", "-b", DEFAULT_BRANCH], paths.workTreePath)
    runGit(["config", "user.name", GIT_AUTHOR], paths.workTreePath)
    runGit(["config", "user.email", GIT_EMAIL], paths.workTreePath)
    runGit(["init", "--bare", "-b", DEFAULT_BRANCH], paths.barePath)
    runGit(["config", "http.receivepack", "true"], paths.barePath)
    runGit(["remote", "add", "origin", paths.barePath], paths.workTreePath)
    if (autoInit) {
      writeFileSync(join(paths.workTreePath, "README.md"), `# ${normalized}\n\n${description || "An Adrian repository."}\n`)
      runGit(["add", "README.md"], paths.workTreePath)
      runGit(["commit", "-m", "Initial commit"], paths.workTreePath)
      runGit(["push", "-u", "origin", DEFAULT_BRANCH], paths.workTreePath)
    }
    runGit(["update-server-info"], paths.barePath)
  })

  const metadata: LocalRepositoryMetadata = {
    archived: false,
    createdAt: now,
    defaultBranch: DEFAULT_BRANCH,
    description,
    homepage,
    name: normalized,
    owner: normalizedOwner,
    private: isPrivate,
    size: 0,
    starredBy: [],
    topics: [],
    updatedAt: now,
  }
  writeMetadata([...readMetadata(), metadata])

  return toHandle(metadata)
}

// Moves the files of a repository to its new name.
function renameRepositoryFiles(repo: LocalRepositoryHandle, newName: string) {
  const validation = validateRepositoryName(newName)
  if (!validation.ok) throw new InvalidRepositoryInputError(validation.error)
  // Older versions renamed the entry only. Renaming it back finds its files.
  if (!existsSync(repo.barePath) && !getLocalRepository(repo.owner, newName)) return
  assertRepositoryNameIsFree(repo.owner, newName)

  const target = getRepositoryPaths(repo.owner, newName)
  const releaseDir = getRepositoryReleaseDir(repo.owner, newName)
  rmSync(releaseDir, { force: true, recursive: true })
  const moved: Array<[string, string]> = []
  try {
    for (const [from, to] of [
      [repo.barePath, target.barePath],
      [repo.workTreePath, target.workTreePath],
      [getRepositoryReleaseDir(repo.owner, repo.name), releaseDir],
    ]) {
      if (!existsSync(from)) continue
      mkdirSync(dirname(to), { recursive: true })
      renameSync(from, to)
      moved.push([from, to])
    }
    runGit(["remote", "set-url", "origin", target.barePath], target.workTreePath)
    updateReleaseNames(repo.owner, newName)
  } catch (error) {
    for (const [from, to] of moved.reverse()) renameSync(to, from)
    throw error
  }
}

export function updateLocalRepositoryMetadata(owner: string, name: string, input: Partial<LocalRepositoryMetadata> & { default_branch?: string | null }) {
  const current = getLocalRepository(owner, name)
  if (!current) throw new Error("Repository not found")
  const defaultBranch = input.default_branch ?? input.defaultBranch ?? current.defaultBranch
  if (defaultBranch !== current.defaultBranch && !branchExists(current.barePath, defaultBranch)) {
    throw new InvalidRepositoryInputError("The default branch does not exist")
  }
  const newName = input.name ? normalizeRepositoryName(input.name) : current.name
  if (newName !== current.name) renameRepositoryFiles(current, newName)
  return updateRepoMetadata(owner, name, (repo) => ({
    ...repo,
    archived: input.archived ?? repo.archived,
    defaultBranch,
    description: input.description ?? repo.description,
    homepage: input.homepage ?? repo.homepage ?? null,
    name: newName,
    private: input.private ?? repo.private,
    updatedAt: new Date().toISOString(),
  }))
}

export function forkLocalRepository(
  owner: string,
  name: string,
  newOwner: string,
  newName: string
) {
  const source = getLocalRepository(owner, name)
  if (!source) throw new Error("Source repository not found")

  const normalizedNewOwner = normalizeOwner(newOwner)
  const normalizedNewName = normalizeRepositoryName(newName)
  const validation = validateRepositoryName(normalizedNewName)
  if (!validation.ok) throw new Error(validation.error)
  const ownerValidation = validateUsername(normalizedNewOwner)
  if (!ownerValidation.ok) throw new Error(ownerValidation.error)
  assertRepositoryNameIsFree(normalizedNewOwner, normalizedNewName)
  if (!branchExists(source.barePath, source.defaultBranch)) {
    throw new Error("This repository has no commits to fork")
  }

  ensureLocalGitStorage()
  const now = new Date().toISOString()
  const paths = getRepositoryPaths(normalizedNewOwner, normalizedNewName)
  setUpRepositoryFiles(normalizedNewOwner, normalizedNewName, () => {
    mkdirSync(paths.workTreePath, { recursive: true })
    mkdirSync(paths.barePath, { recursive: true })

    runGit(["init", "-b", source.defaultBranch], paths.workTreePath)
    runGit(["config", "user.name", GIT_AUTHOR], paths.workTreePath)
    runGit(["config", "user.email", GIT_EMAIL], paths.workTreePath)
    runGit(["init", "--bare", "-b", source.defaultBranch], paths.barePath)
    runGit(["config", "http.receivepack", "true"], paths.barePath)
    runGit(["remote", "add", "origin", paths.barePath], paths.workTreePath)
    runGit(["remote", "add", "upstream", source.barePath], paths.workTreePath)
    runGit(["fetch", "upstream"], paths.workTreePath)
    runGit(["checkout", source.defaultBranch], paths.workTreePath)
    runGit(["push", "-u", "origin", `${source.defaultBranch}:${source.defaultBranch}`], paths.workTreePath)
    runGit(["remote", "remove", "upstream"], paths.workTreePath)
    runGit(["update-server-info"], paths.barePath)
  })

  const metadata: LocalRepositoryMetadata = {
    archived: false,
    createdAt: now,
    defaultBranch: source.defaultBranch,
    description: source.description,
    fork: true,
    forkedFrom: { owner: normalizeOwner(owner), name: normalizeRepositoryName(name) },
    homepage: source.homepage,
    name: normalizedNewName,
    owner: normalizedNewOwner,
    private: source.private,
    size: 0,
    starredBy: [],
    topics: [],
    updatedAt: now,
  }
  writeMetadata([...readMetadata(), metadata])

  return toHandle(metadata)
}

export function listForkedRepositories(owner: string, name: string) {
  const normalizedOwner = normalizeOwner(owner)
  const normalizedName = normalizeRepositoryName(name)
  return readMetadata().filter(
    (repo) =>
      repo.fork &&
      repo.forkedFrom?.owner === normalizedOwner &&
      repo.forkedFrom?.name === normalizedName
  )
}

export function deleteLocalRepository(owner: string, name: string) {
  const repo = getLocalRepository(owner, name)
  if (!repo) throw new Error("Repository not found")
  removeRepositoryFiles(repo.owner, repo.name)
  writeMetadata(readMetadata().filter((item) => !(item.owner === repo.owner && item.name === repo.name)))
}

export function commitRepositoryChanges(owner: string, name: string, message: string) {
  const repo = getLocalRepository(owner, name)
  if (!repo) throw new Error("Repository not found")

  runGit(["add", "-A"], repo.workTreePath)
  const status = runGit(["status", "--porcelain"], repo.workTreePath)
  if (status) {
    runGit(["commit", "-m", message || "Update files"], repo.workTreePath)
    runGit(["push", "origin", repo.defaultBranch], repo.workTreePath)
    runGit(["update-server-info"], repo.barePath)
  }

  updateRepoMetadata(owner, name, (item) => ({ ...item, updatedAt: new Date().toISOString() }))
}

export function syncLocalRepositoryWorkTree(owner: string, name: string) {
  const repo = getLocalRepository(owner, name)
  if (!repo) throw new Error("Repository not found")

  runGit(["fetch", "origin"], repo.workTreePath)
  const remoteBranch = `origin/${repo.defaultBranch}`
  if (!refExists(repo.workTreePath, remoteBranch)) return

  // The work tree only mirrors the branch. Without -f, files left by an
  // interrupted sync would make every later sync fail.
  runGit(["checkout", "-f", "-B", repo.defaultBranch, remoteBranch], repo.workTreePath)
  runGit(["reset", "--hard", remoteBranch], repo.workTreePath)
  runGit(["update-server-info"], repo.barePath)
  updateRepoMetadata(owner, name, (item) => ({ ...item, updatedAt: new Date().toISOString() }))
}

type FileWrite = { branch?: string; content: string; message?: string; path: string; sha?: string }
type FileDelete = { branch?: string; message: string; path: string; sha: string }

export function writeRepositoryFile({ owner, name, ...input }: FileWrite & { owner: string; name: string }) {
  return changeRepositoryFile(owner, name, { ...input, action: "write" })
}

export function deleteLocalRepositoryFile(owner: string, name: string, input: FileDelete) {
  return changeRepositoryFile(owner, name, { ...input, action: "delete" })
}

function trySyncWorkTree(owner: string, name: string) {
  try {
    syncLocalRepositoryWorkTree(owner, name)
    return true
  } catch (error) {
    console.error("Work tree sync failed", error)
    return false
  }
}

function changeRepositoryFile(
  owner: string,
  name: string,
  input: (FileWrite & { action: "write" }) | (FileDelete & { action: "delete" })
) {
  const invalid = { error: "validation_failed", status: 422 } as const
  const conflict = { error: "conflict", status: 409 } as const
  const valid = (value: unknown): value is string => typeof value === "string" && !value.includes("\0")
  if (!valid(owner) || !valid(name) || !valid(input.path) ||
      (input.branch !== undefined && !valid(input.branch)) ||
      (input.sha !== undefined && (!valid(input.sha) || !input.sha)) ||
      (input.message !== undefined && (!valid(input.message) || !input.message.trim())) ||
      (input.action === "write" ? !valid(input.content) : !input.sha || !input.message)) {
    return invalid
  }
  const repo = getLocalRepository(owner, name)
  if (!repo) return { error: "not_found", status: 404 } as const
  const branch = input.branch ?? repo.defaultBranch
  if (branch !== repo.defaultBranch) {
    return { error: "unsupported_branch", status: 422 } as const
  }
  const parts = input.path.split("/")
  if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    return invalid
  }
  // File systems refuse longer names, which would stop the work tree updating.
  if (input.action === "write" && !input.sha && parts.some((part) => Buffer.byteLength(part) > 255)) {
    return invalid
  }

  const ref = `refs/heads/${branch}`
  const cwd = repo.barePath
  const parent = refExists(cwd, ref) ? runGit(["rev-parse", ref], cwd) : ""
  const lookup = (path: string) => parent
    ? runGit(["--literal-pathspecs", "ls-tree", "-z", parent, "--", path], cwd).split("\t")[0].split(" ")
    : []
  const [mode, type, sha] = lookup(input.path)
  const missing = input.action === "delete" && type !== "blob"
  // No SHA means create only. Never replace a directory or traverse a symlink.
  if (missing || sha !== input.sha) {
    // Pages read the work tree, so catch it up in case an earlier sync failed.
    trySyncWorkTree(owner, name)
    return missing ? ({ error: "not_found", status: 404 } as const) : conflict
  }
  if (input.action === "write") {
    if (mode && mode !== "100644" && mode !== "100755") return invalid
    if (mode && !isTextBlob(cwd, sha)) return { error: "not_text", status: 422 } as const
    if (!mode && parent) {
      for (let i = 1; i < parts.length; i++) {
        const [, ancestor] = lookup(parts.slice(0, i).join("/"))
        if (!ancestor) break
        if (ancestor !== "tree") return conflict
      }
    }
  }

  const directory = mkdtempSync(join(tmpdir(), "adrian-file-"))
  try {
    const env = { GIT_INDEX_FILE: join(directory, "index"), GIT_WORK_TREE: directory }
    runGit(["read-tree", parent || "--empty"], cwd, env)
    let content: { sha: string } | undefined
    if (input.action === "write") {
      const blob = gitOutput(["hash-object", "-w", "--stdin"], cwd, env, input.content).trim()
      try {
        runGit(["update-index", "--add", "--cacheinfo", mode || "100644", blob, input.path], cwd, env)
      } catch (error) {
        // Git refuses some names itself, such as "git~1".
        if (String((error as { stderr?: unknown }).stderr).includes("Invalid path")) return invalid
        throw error
      }
      content = { sha: blob }
    } else {
      runGit(["update-index", "--force-remove", "--", input.path], cwd, env)
    }
    const tree = runGit(["write-tree"], cwd, env)
    const message = input.message ?? `Update ${input.path}`
    const commit = runGit(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], cwd)
    try {
      // An empty expected value requires that the branch still does not exist.
      runGit(["update-ref", ref, commit, parent], cwd)
    } catch (error) {
      if (!refExists(cwd, ref) || runGit(["rev-parse", ref], cwd) !== parent) {
        trySyncWorkTree(owner, name)
        return conflict
      }
      throw error
    }
    // The commit is already published, so a failed sync is not a failed change.
    const syncPending = !trySyncWorkTree(owner, name)
    return { commit: { sha: commit }, content, status: 200, syncPending } as const
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
}

function getTreeEntries(owner: string, name: string, path = "", branch?: string) {
  const repo = getLocalRepository(owner, name)
  if (!repo) return []
  const ref = branch || repo.defaultBranch
  if (!refExists(repo.workTreePath, ref)) return []
  const treeish = path ? `${ref}:${path}` : ref
  try {
    return gitOutput(["ls-tree", "-z", treeish], repo.workTreePath)
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const separator = line.indexOf("\t")
        const meta = line.slice(0, separator)
        const fileName = line.slice(separator + 1)
        const [mode, type, sha] = meta.split(" ")
        const fullPath = path ? `${path}/${fileName}` : fileName
        const size = type === "blob" ? Number(runGit(["cat-file", "-s", sha], repo.workTreePath)) : 0
        return { mode, name: fileName, path: fullPath, sha, size, type: type === "tree" ? "dir" as const : "file" as const }
      })
  } catch {
    return []
  }
}

export function getRepositoryContents(owner: string, name: string, path = "", branch?: string): LocalRepositoryContent[] {
  return getTreeEntries(owner, name, path, branch)
}

export function getRepositoryFiles(owner: string, name: string, branch?: string) {
  const repo = getLocalRepository(owner, name)
  if (!repo) return []
  if (!refExists(repo.workTreePath, branch || repo.defaultBranch)) return []
  try {
    return gitOutput(["ls-tree", "-rz", "--name-only", branch || repo.defaultBranch], repo.workTreePath).split("\0").filter(Boolean)
  } catch {
    return []
  }
}

export function getRepositoryFileText(owner: string, name: string, path: string, branch?: string) {
  const repo = getLocalRepository(owner, name)
  if (!repo) return null
  const normalized = normalize(path)
  if (normalized.startsWith("..")) return null
  if (!refExists(repo.workTreePath, branch || repo.defaultBranch)) return null
  try {
    const sha = runGit(["rev-parse", `${branch || repo.defaultBranch}:${normalized}`], repo.workTreePath)
    return { content: gitOutput(["cat-file", "blob", sha], repo.workTreePath), isText: isTextBlob(repo.workTreePath, sha), name: basename(normalized), path: normalized, sha }
  } catch {
    return null
  }
}

// Reads a regular file from the object database. Symlinks and submodules are
// refused, and nothing outside the repository can be reached.
export function readRepositoryBlob(owner: string, name: string, path: string, branch?: string) {
  const repo = getLocalRepository(owner, name)
  if (!repo) return null
  const cwd = repo.barePath
  const ref = branch || repo.defaultBranch
  if (!refExists(cwd, ref)) return null
  try {
    const commit = runGit(["rev-parse", "--verify", `${ref}^{commit}`], cwd)
    const entry = runGit(["--literal-pathspecs", "ls-tree", "-z", commit, "--", path], cwd)
    const [mode, , sha] = entry.split("\t")[0].split(" ")
    if (mode !== "100644" && mode !== "100755") return null
    return execFileSync("git", ["cat-file", "blob", sha], { cwd, maxBuffer: Infinity })
  } catch {
    return null
  }
}

export function getRepositoryReadme(owner: string, name: string, branch?: string) {
  for (const path of ["README.md", "readme.md", "README"]) {
    const file = getRepositoryFileText(owner, name, path, branch)
    if (file) return file
  }
  return null
}

export function getRepositoryCommits(owner: string, name: string, limit = 20, branch?: string) {
  const repo = getLocalRepository(owner, name)
  if (!repo) return []
  if (!refExists(repo.workTreePath, branch || repo.defaultBranch)) return []
  try {
    return runGit(["log", `-${limit}`, "--date=iso-strict", "--format=%H%x1f%an%x1f%ad%x1f%s", branch || repo.defaultBranch], repo.workTreePath)
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, author, date, message] = line.split("\x1f")
        return { author, date, message, sha }
      })
  } catch {
    return []
  }
}

const LANGUAGE_BY_EXT: Record<string, string> = {
  ".css": "CSS",
  ".go": "Go",
  ".html": "HTML",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".json": "JSON",
  ".md": "Markdown",
  ".py": "Python",
  ".rs": "Rust",
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
}

export function getRepositoryLanguages(owner: string, name: string) {
  const repo = getLocalRepository(owner, name)
  if (!repo) return {}
  const languages: Record<string, number> = {}
  if (!refExists(repo.workTreePath, repo.defaultBranch)) return languages
  try {
    const entries = gitOutput(["ls-tree", "-rlz", repo.defaultBranch], repo.workTreePath)
    for (const entry of entries.split("\0").filter(Boolean)) {
      const separator = entry.indexOf("\t")
      const [mode, , , size] = entry.slice(0, separator).split(/ +/)
      const language = LANGUAGE_BY_EXT[extname(entry.slice(separator + 1)).toLowerCase()]
      if (!language || !mode.startsWith("100")) continue
      languages[language] = (languages[language] ?? 0) + Number(size)
    }
  } catch {
    return {}
  }
  return languages
}

function readRepositoryReleases(owner: string, name: string): LocalRepositoryRelease[] {
  const path = getRepositoryReleasesPath(owner, name)
  if (!existsSync(path)) return []
  return JSON.parse(readFileSync(path, "utf8")) as LocalRepositoryRelease[]
}

function writeRepositoryReleases(owner: string, name: string, releases: LocalRepositoryRelease[]) {
  const dir = getRepositoryReleaseDir(owner, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(getRepositoryReleasesPath(owner, name), `${JSON.stringify(releases, null, 2)}\n`)
}

function buildReleaseAssetUrl(owner: string, repo: string, tag: string, name: string) {
  return `/api/repository-releases/assets?owner=${encodeURIComponent(owner)}&repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}&name=${encodeURIComponent(name)}`
}

// Releases store the repository name and links that contain it.
function updateReleaseNames(owner: string, name: string) {
  const releases = readRepositoryReleases(owner, name)
  if (releases.length === 0) return
  writeRepositoryReleases(owner, name, releases.map((release) => ({
    ...release,
    assets: release.assets.map((asset) => ({
      ...asset,
      downloadUrl: buildReleaseAssetUrl(owner, name, release.tagName, asset.name),
    })),
    repo: name,
  })))
}

export function listRepositoryReleases(owner: string, name: string) {
  return readRepositoryReleases(owner, name).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export function createLocalRepositoryRelease({
  assets = [],
  body = null,
  name = null,
  owner,
  repo,
  tagName,
}: {
  assets?: Array<{ content: Buffer | string; contentType?: string; name: string }>
  body?: string | null
  name?: string | null
  owner: string
  repo: string
  tagName: string
}) {
  const repository = getLocalRepository(owner, repo)
  if (!repository) throw new Error("Repository not found")
  const normalizedTag = tagName.trim()
  if (!normalizedTag) throw new Error("Tag is required")
  // The tag names a directory.
  if (/^\.+$/.test(normalizedTag)) throw new Error("Tag is not valid")

  const releaseDir = getRepositoryReleaseDir(owner, repo)
  const assetDir = join(releaseDir, "assets", normalizedTag.replace(/[^A-Za-z0-9._-]/g, "-"))
  mkdirSync(assetDir, { recursive: true })

  const now = new Date().toISOString()
  const releaseAssets: LocalReleaseAsset[] = assets.map((asset) => {
    const safeName = basename(asset.name).replace(/[/\\]/g, "-")
    const content = Buffer.isBuffer(asset.content) ? asset.content : Buffer.from(asset.content)
    writeFileSync(join(assetDir, safeName), content)
    return {
      contentType: asset.contentType || "application/octet-stream",
      downloadUrl: buildReleaseAssetUrl(repository.owner, repository.name, normalizedTag, safeName),
      name: safeName,
      size: content.length,
    }
  })

  const release: LocalRepositoryRelease = {
    assets: releaseAssets,
    body,
    createdAt: now,
    name,
    owner: normalizeOwner(owner),
    repo: normalizeRepositoryName(repo),
    tagName: normalizedTag,
  }

  const next = [release, ...readRepositoryReleases(owner, repo).filter((item) => item.tagName !== normalizedTag)]
  writeRepositoryReleases(owner, repo, next)
  return release
}

export function readLocalReleaseAsset(owner: string, repo: string, tagName: string, assetName: string) {
  const release = readRepositoryReleases(owner, repo).find((item) => item.tagName === tagName)
  const safeName = basename(assetName).replace(/[/\\]/g, "-")
  const asset = release?.assets.find((item) => item.name === safeName)
  if (!release || !asset) return null
  const assetPath = join(
    getRepositoryReleaseDir(owner, repo),
    "assets",
    tagName.replace(/[^A-Za-z0-9._-]/g, "-"),
    safeName
  )
  if (!existsSync(assetPath)) return null
  return { ...asset, content: readFileSync(assetPath) }
}

export function removeAllLocalRepositoriesForTests() {
  rmSync(getDataDir(), { force: true, recursive: true })
}

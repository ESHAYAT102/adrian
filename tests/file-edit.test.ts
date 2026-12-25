import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const session = vi.hoisted(() => ({ login: "eshayat" }))
vi.mock("@/lib/session", () => ({
  getSessionUser: async () => ({
    accessToken: "test",
    email: null,
    image: null,
    login: session.login,
    name: null,
  }),
}))

import { DELETE, PATCH } from "@/app/api/repository-file/route"
import {
  createLocalRepository,
  getRepositoryContents,
  getRepositoryFiles,
  getRepositoryFileText,
} from "@/lib/local-git"

const owner = "eshayat"
const repo = "demo"
let dataDir: string
let previousDataDir: string | undefined
let local: ReturnType<typeof createLocalRepository>

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: local.barePath, encoding: "utf8" }).trim()
const head = () => git("rev-parse", "refs/heads/main")
const readme = () => getRepositoryFileText(owner, repo, "README.md")!

async function send(
  handler: typeof PATCH,
  fields: Record<string, unknown> | string
) {
  const body =
    typeof fields === "string"
      ? fields
      : JSON.stringify({ owner, repo, branch: "main", message: "Change", ...fields })
  const response = await handler(
    new Request("http://localhost/api/repository-file", { body, method: "POST" })
  )
  return { status: response.status, data: await response.json() }
}

beforeEach(() => {
  previousDataDir = process.env.ADRIAN_DATA_DIR
  dataDir = mkdtempSync(join(tmpdir(), "adrian-edit-"))
  process.env.ADRIAN_DATA_DIR = dataDir
  session.login = owner
  local = createLocalRepository({ name: repo, owner })
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dataDir, { force: true, recursive: true })
  if (previousDataDir === undefined) delete process.env.ADRIAN_DATA_DIR
  else process.env.ADRIAN_DATA_DIR = previousDataDir
})

describe("editing files", () => {
  it("commits the exact text and returns the real commit and blob IDs", async () => {
    const parent = head()
    const content = "\n  first\r\nlast\n\n"
    const { status, data } = await send(PATCH, {
      content,
      path: "README.md",
      sha: readme().sha,
    })

    expect(status).toBe(200)
    expect(data.syncPending).toBe(false)
    expect(data.commit.sha).toBe(head())
    expect(git("rev-parse", "main^")).toBe(parent)
    expect(git("log", "-1", "--format=%s", "main")).toBe("Change")
    expect(readme()).toMatchObject({ content, sha: data.content.sha })
    expect(readFileSync(join(local.workTreePath, "README.md"), "utf8")).toBe(content)
  })

  it("refuses a stale file and leaves the branch alone", async () => {
    const { sha } = readme()
    await send(PATCH, { content: "newer", path: "README.md", sha })
    const before = head()

    const stale = await send(PATCH, { content: "older", path: "README.md", sha })
    expect(stale).toEqual({ status: 409, data: { error: "conflict" } })
    expect(head()).toBe(before)
    expect(readme().content).toBe("newer")
  })

  it("does not write to the default branch when another is named", async () => {
    git("branch", "other")
    const before = head()
    const result = await send(PATCH, {
      branch: "other",
      content: "x",
      path: "README.md",
      sha: readme().sha,
    })
    expect(result).toEqual({ status: 422, data: { error: "unsupported_branch" } })
    expect(head()).toBe(before)
    expect(git("rev-parse", "other")).toBe(before)
  })

  it("creates new files without replacing anything", async () => {
    const created = await send(PATCH, { content: "new", path: "docs/a.txt" })
    expect(created.status).toBe(200)
    expect(git("show", "main:docs/a.txt")).toBe("new")

    for (const path of ["docs/a.txt", "docs", "README.md/child"]) {
      expect((await send(PATCH, { content: "x", path })).status, path).toBe(409)
    }
    const gone = await send(PATCH, { content: "x", path: "gone.txt", sha: "a".repeat(40) })
    expect(gone.status).toBe(409)
    expect(head()).toBe(created.data.commit.sha)
  })

  it("creates the first file of an empty repository", async () => {
    local = createLocalRepository({ autoInit: false, name: "empty", owner })
    const { status, data } = await send(PATCH, {
      content: "hello",
      path: "first.txt",
      repo: "empty",
    })
    expect(status).toBe(200)
    expect(data.commit.sha).toBe(head())
    expect(getRepositoryFileText(owner, "empty", "first.txt")?.content).toBe("hello")
  })

  it("keeps the executable bit", async () => {
    git("update-ref", "refs/heads/main", execFileSync("git", [
      "commit-tree", execFileSync("git", ["mktree"], {
        cwd: local.barePath,
        encoding: "utf8",
        input: `100755 blob ${readme().sha}\trun.sh\n`,
      }).trim(), "-p", head(), "-m", "Script",
    ], {
      cwd: local.barePath,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: "t@example.com", GIT_AUTHOR_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t",
      },
    }).trim())
    const sha = git("rev-parse", "main:run.sh")
    expect((await send(PATCH, { content: "x", path: "run.sh", sha })).status).toBe(200)
    expect(git("ls-tree", "main", "run.sh")).toMatch(/^100755 /)
  })

  it("only lets the owner change files", async () => {
    session.login = "mallory"
    const before = head()
    const input = { content: "x", path: "README.md", sha: readme().sha }
    expect((await send(PATCH, input)).status).toBe(403)
    expect((await send(DELETE, input)).status).toBe(403)
    expect(head()).toBe(before)
  })
})

describe("unusual file names", () => {
  it.each(["café.txt", "tab\there.txt", 'quo"te.txt', "new\nline.txt", " space "])(
    "lists, edits and deletes %j",
    async (name) => {
      const path = `dir é/${name}`
      expect((await send(PATCH, { content: "one", path })).status).toBe(200)
      const [entry] = getRepositoryContents(owner, repo, "dir é")
      expect(entry).toMatchObject({ name, path, type: "file" })
      expect(getRepositoryFiles(owner, repo)).toContain(path)

      const { sha } = entry
      const edited = await send(PATCH, { content: "two", path, sha })
      expect(edited.status).toBe(200)
      expect(getRepositoryFileText(owner, repo, path)?.content).toBe("two")
      const removed = await send(DELETE, { path, sha: edited.data.content.sha })
      expect(removed.status).toBe(200)
      expect(getRepositoryFiles(owner, repo)).toEqual(["README.md"])
    }
  )
})

describe("work tree sync failure", () => {
  it.each([["edit", PATCH], ["delete", DELETE]] as const)(
    "still reports a committed %s, and a later conflict catches up",
    async (_action, handler) => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      const { sha } = readme()
      const lock = join(local.workTreePath, ".git", "index.lock")
      writeFileSync(lock, "")

      const input = { content: "saved", path: "README.md", sha }
      const { status, data } = await send(handler, input)
      expect(status).toBe(200)
      expect(data.syncPending).toBe(true)
      expect(data.commit.sha).toBe(head())
      expect(readme().sha).toBe(sha)

      rmSync(lock)
      const retry = await send(handler, input)
      expect(retry.status).toBe(handler === PATCH ? 409 : 404)
      expect(head()).toBe(data.commit.sha)
      expect(getRepositoryFileText(owner, repo, "README.md")?.content).toBe(
        handler === PATCH ? "saved" : undefined
      )
    }
  )
})

describe("invalid requests", () => {
  it("answers 422 for null bytes and values that are not strings", async () => {
    const before = head()
    const good = { content: "x", path: "README.md", sha: readme().sha }
    for (const handler of [PATCH, DELETE]) {
      for (const field of ["owner", "repo", "path", "branch", "message", "sha"]) {
        for (const value of ["a\0b", 1, null, {}, ["README.md"], true, ""]) {
          const result = await send(handler, { ...good, [field]: value })
          expect(result, `${field}=${JSON.stringify(value)}`).toEqual({
            status: 422,
            data: { error: "validation_failed" },
          })
        }
      }
      for (const body of ["", "{", "null", "1", '"text"', "[]"]) {
        expect((await send(handler, body)).status, body).toBe(422)
      }
    }
    for (const content of ["a\0b", 1, null, undefined, {}]) {
      expect((await send(PATCH, { ...good, content })).status).toBe(422)
    }
    expect((await send(DELETE, { ...good, sha: undefined })).status).toBe(422)
    expect(head()).toBe(before)
  })

  it("answers 422 for unsafe paths", async () => {
    for (const path of ["../x", "a/../x", "/x", "a//b", "./x", ".git/config", "a/.GIT/x", "git~1/x"]) {
      expect((await send(PATCH, { content: "x", path })).status, path).toBe(422)
    }
  })
})

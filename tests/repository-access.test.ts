import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const session = vi.hoisted(() => ({ login: null as string | null }))
vi.mock("@/lib/session", () => ({
  getSessionUser: async () => viewer(session.login),
}))
vi.mock("next/navigation", () => ({ useRouter: () => ({}) }))

import { GET as gitGet, POST as gitPost } from "@/app/[username]/[repo]/[...path]/route"
import { GET as getMarkdown } from "@/app/agent-markdown/route"
import { GET as getContents } from "@/app/api/repository-contents/route"
import { GET as getMedia } from "@/app/api/repository-media/route"
import { GET as getRelease } from "@/app/api/repository-releases/route"
import { GET as getAsset } from "@/app/api/repository-releases/assets/route"
import { GET as getAvatar } from "@/app/api/users/[username]/avatar/route"
import MarkdownPreview from "@/components/MarkdownPreview"
import { assignAdmin } from "@/lib/admin-store"
import * as github from "@/lib/github"
import {
  createLocalRepository,
  createLocalRepositoryRelease,
  getRepositoryLanguages,
  syncLocalRepositoryWorkTree,
} from "@/lib/local-git"
import { createLocalUser } from "@/lib/local-users"
import { NextRequest } from "next/server"

const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xfe, 10])
const origin = "http://localhost"
let root: string
let previousDataDir: string | undefined

function viewer(login: string | null) {
  return login ? { accessToken: "test", email: null, image: null, login, name: null } : null
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
}

function commit(cwd: string, message: string) {
  git(cwd, "add", "-A")
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", message)
}

function createRepository(name: string, isPrivate: boolean) {
  const repo = createLocalRepository({ name, owner: "alice", private: isPrivate })
  const clone = join(root, `clone-${name}`)
  git(root, "clone", repo.barePath, clone)
  mkdirSync(join(clone, "docs"))
  writeFileSync(join(clone, "docs/my logo.png"), png)
  writeFileSync(join(clone, "image.svg"), svg)
  writeFileSync(join(clone, "page.html"), "<script>alert(1)</script>")
  writeFileSync(join(clone, "code.ts"), "12345")
  symlinkSync(join(root, "outside.ts"), join(clone, "link.png"))
  symlinkSync(join(root, "outside.ts"), join(clone, "link.ts"))
  symlinkSync(root, join(clone, "folder"))
  symlinkSync("image.svg", join(clone, "inside.svg"))
  git(clone, "update-index", "--add", "--cacheinfo", `160000,${git(clone, "rev-parse", "HEAD")},module`)
  commit(clone, "Add files")
  git(clone, "push", "origin", "main")
  git(clone, "checkout", "-b", "feature")
  writeFileSync(join(clone, "image.svg"), "feature")
  commit(clone, "Change image")
  git(clone, "push", "origin", "feature")
  syncLocalRepositoryWorkTree("alice", name)
  createLocalRepositoryRelease({
    assets: [{ content: "asset", contentType: "text/html", name: "a.html" }],
    owner: "alice",
    repo: name,
    tagName: "v1",
  })
  return repo
}

function media(repo: string, path: string, branch?: string) {
  const query = new URLSearchParams({ owner: "alice", path, repo })
  if (branch) query.set("branch", branch)
  return getMedia(new Request(`${origin}/api/repository-media?${query}`))
}

async function snapshot(response: Response) {
  return {
    body: await response.text(),
    headers: Object.fromEntries(response.headers),
    status: response.status,
  }
}

beforeAll(() => {
  previousDataDir = process.env.ADRIAN_DATA_DIR
  root = mkdtempSync(join(tmpdir(), "adrian-access-"))
  process.env.ADRIAN_DATA_DIR = join(root, "data")
  writeFileSync(join(root, "outside.ts"), "outside the repository")
  createRepository("open", false)
  createRepository("hidden", true)
  assignAdmin("admin")
  createLocalUser({ password: "password-alice", username: "alice" })
  createLocalUser({ password: "password-bob", username: "bob" })
}, 60_000)

beforeEach(() => {
  session.login = null
})

afterAll(() => {
  rmSync(root, { force: true, recursive: true })
  if (previousDataDir === undefined) delete process.env.ADRIAN_DATA_DIR
  else process.env.ADRIAN_DATA_DIR = previousDataDir
})

describe("repository media", () => {
  it("serves exact bytes from the requested branch or commit", async () => {
    const image = await media("open", "./docs//my logo.png")
    expect(image.status).toBe(200)
    expect(image.headers.get("Content-Type")).toBe("image/png")
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png)

    expect(await (await media("open", "image.svg")).text()).toBe(svg)
    expect(await (await media("open", "image.svg", "feature")).text()).toBe("feature")
    const first = git(join(root, "clone-open"), "rev-parse", "main~1")
    expect((await media("open", "image.svg", first)).status).toBe(404)
    expect((await media("open", "image.svg", "none")).status).toBe(404)
    expect((await media("open", "image.svg", "--all")).status).toBe(404)
  })

  it.each(["link.png", "folder/outside.ts", "inside.svg", "module", "docs", "none.png", "a\0b", "*.svg"])(
    "does not serve %j",
    async (path) => {
      expect((await media("open", path)).status).toBe(404)
    }
  )

  it.each([".git/config", ".GIT/config", "../outside.ts", "docs/../../outside.ts", "/"])(
    "refuses the path %j",
    async (path) => {
      expect((await media("open", path)).status).toBe(400)
    }
  )

  it("does not let files run scripts or stay in caches", async () => {
    for (const path of ["image.svg", "page.html"]) {
      const { headers } = await media("open", path)
      expect(headers.get("X-Content-Type-Options")).toBe("nosniff")
      expect(headers.get("Content-Security-Policy")).toMatch(/default-src 'none'.*; sandbox$/)
      expect(headers.get("Cache-Control")).toBe("private, no-store")
    }
    const html = await media("open", "page.html")
    expect(html.headers.get("Content-Type")).toBe("application/octet-stream")
    expect(html.headers.get("Content-Disposition")).toBe("attachment")
  })

  it("does not measure files outside the repository", () => {
    expect(getRepositoryLanguages("alice", "open").TypeScript).toBe(5)
  })
})

describe("private repositories", () => {
  const routes: Array<[string, (repo: string) => Promise<Response>]> = [
    ["media", (repo) => media(repo, "image.svg")],
    ["media with a bad path", (repo) => media(repo, "../x")],
    ["contents", (repo) => getContents(new NextRequest(`${origin}/?owner=alice&repo=${repo}`))],
    ["release", (repo) => getRelease(new Request(`${origin}/?owner=alice&repo=${repo}&tag=v1&name=a.html`))],
    ["release asset", (repo) => getAsset(new Request(`${origin}/?owner=alice&repo=${repo}&tag=v1&name=a.html`))],
  ]

  it.each(routes)("%s looks missing to other viewers", async (_name, load) => {
    for (const login of [null, "bob"]) {
      session.login = login
      expect(await snapshot(await load("hidden"))).toEqual(await snapshot(await load("missing")))
    }
    const visible = await snapshot(await load("open"))
    for (const login of ["alice", "admin"]) {
      session.login = login
      const response = await snapshot(await load("hidden"))
      expect(response.status).toBe(visible.status)
      expect(response.headers).toEqual(visible.headers)
    }
  })

  it("is applied to page data, lists, stars and forks", async () => {
    for (const user of [null, viewer("bob")]) {
      expect(await github.getGitHubRepositoryPageData("alice", "hidden", user)).toBeNull()
      expect((await github.getGitHubRepository("alice", "hidden", user)).repository).toBeNull()
      expect(await github.getGitHubRepositoryBranches("alice", "hidden", user)).toEqual([])
      expect(await github.getGitHubRepositoryCommits("alice", "hidden", user)).toEqual([])
      expect(await github.getGitHubRepositoryCommitCount("alice", "hidden", user)).toBe(0)
      expect(await github.getGitHubRepositoryReadme("alice", "hidden", user)).toBeNull()
      expect(await github.getGitHubRepositoryReleases("alice", "hidden", user)).toEqual([])
      expect(await github.getGitHubRepositoryLanguages("alice", "hidden", user)).toEqual({})
      expect((await github.getAllRepositories(user)).map((repo) => repo.name)).toEqual(["open"])
      expect((await github.getTrendingRepositories(user)).map((repo) => repo.name)).toEqual(["open"])
      expect(JSON.stringify(await github.getGitHubActivity("alice", user))).not.toContain("hidden")
      expect((await github.getGitHubProfilePageData("alice", user)).repositories).toHaveLength(1)
    }
    const bob = viewer("bob")!
    expect(await github.forkGitHubRepository(bob, "alice", "hidden", "copy")).toMatchObject({ status: 404 })
    expect(await github.starGitHubRepository(bob, "alice", "hidden")).toMatchObject({ status: 404 })
    for (const login of ["alice", "admin"]) {
      expect(await github.getGitHubRepositoryPageData("alice", "hidden", viewer(login))).not.toBeNull()
      expect(await github.getAllRepositories(viewer(login))).toHaveLength(2)
    }
    const markdown = await getMarkdown(new Request(`${origin}/agent-markdown?xenon_path=/alice/hidden`))
    expect(markdown.status).toBe(404)
  })

  it("needs the owner's password over Git, like a missing repository", async () => {
    const load = (repo: string, path: string, user?: string, handler = gitGet) =>
      handler(
        new Request(`${origin}/alice/${repo}.git/${path}`, {
          headers: user
            ? { Authorization: `Basic ${Buffer.from(`${user}:password-${user}`).toString("base64")}` }
            : {},
          method: handler === gitPost ? "POST" : "GET",
        }),
        {
          params: Promise.resolve({
            path: path.split("?")[0].split("/"),
            repo: `${repo}.git`,
            username: "alice",
          }),
        }
      )

    const refs = "info/refs?service=git-upload-pack"
    for (const path of ["HEAD", refs]) {
      for (const user of [undefined, "bob"]) {
        const hidden = await snapshot(await load("hidden", path, user))
        expect(hidden.status).toBe(401)
        expect(hidden).toEqual(await snapshot(await load("missing", path, user)))
      }
      expect((await load("hidden", path, "alice")).status).toBe(200)
      expect((await load("open", path)).status).toBe(200)
      expect((await load("missing", path, "alice")).status).toBe(404)
    }
    expect((await load("hidden", "git-upload-pack", undefined, gitPost)).status).toBe(401)
  })
})

describe("names used in file paths", () => {
  it("refuses separators in new repository names", async () => {
    createLocalRepository({ name: "mine", owner: "bob" })
    const bob = viewer("bob")!
    expect(
      await github.updateGitHubRepositoryMetadata(bob, "bob", "mine", { name: "../alice/hidden" })
    ).toMatchObject({ repository: null, status: 422 })
    expect(
      await github.updateGitHubRepositoryMetadata(bob, "bob", "mine", { description: "x", name: "mine" })
    ).toMatchObject({ repository: { description: "x" } })
    expect(await github.forkGitHubRepository(bob, "alice", "open", "../alice/copy")).toMatchObject({
      repository: null,
    })
  })

  it("only looks for avatars of valid usernames", async () => {
    mkdirSync(join(root, "data/avatars"), { recursive: true })
    const metadata = JSON.stringify({ contentType: "image/png", extension: "png" })
    for (const base of ["avatars/alice", "other"]) {
      writeFileSync(join(root, `data/${base}.json`), metadata)
      writeFileSync(join(root, `data/${base}.png`), png)
    }
    const load = (username: string) =>
      getAvatar(new NextRequest(origin), { params: Promise.resolve({ username }) })
    expect((await load("alice")).status).toBe(200)
    expect((await load("../other")).status).toBe(404)
  })
})

describe("media in pages", () => {
  const render = (markdown: string) =>
    renderToStaticMarkup(
      createElement(MarkdownPreview, {
        markdown,
        repositoryContext: { branch: "a/b", filePath: "docs/guide.md", owner: "alice", repo: "open" },
      })
    ).replaceAll("&amp;", "&")

  it.each([
    ["my%20logo.png", "docs%2Fmy+logo.png"],
    ["./a.png?raw=true#x", "docs%2Fa.png"],
    ["../image.svg", "image.svg"],
    ["/image.svg", "image.svg"],
  ])("loads %s from this server", (source, path) => {
    expect(render(`![x](${source})`)).toContain(
      `src="/api/repository-media?owner=alice&repo=open&branch=a%2Fb&path=${path}"`
    )
  })

  it("keeps absolute URLs", () => {
    expect(render("![x](https://example.invalid/a.png)")).toContain('src="https://example.invalid/a.png"')
  })

  it("links file previews to the media route", async () => {
    const data = await github.getGitHubRepositoryPageData("alice", "open", null, "image.svg", "main")
    const response = await getMedia(new Request(`${origin}${data?.selectedItem?.downloadUrl}`))
    expect(await response.text()).toBe(svg)
    const text = await github.getGitHubRepositoryPageData("alice", "open", null, "page.html")
    expect(text?.selectedItem?.downloadUrl).toBeNull()
  })
})

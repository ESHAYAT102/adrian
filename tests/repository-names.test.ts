import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"

import { addNotification, getUserNotifications } from "@/lib/local-notifications"
import * as github from "@/lib/github"
import * as local from "@/lib/local-git"
import { createLocalUser, deleteLocalUser, getLocalUserByUsername, verifyLocalUserPassword } from "@/lib/local-users"
import { decodeSessionCookie, encodeSessionCookie } from "@/lib/session"

let data: string
let previousDataDir: string | undefined
const user = (login: string) => ({ accessToken: "test", email: null, image: null, login, name: null })
const alice = user("alice")

function readJson(name: string) {
  return JSON.parse(readFileSync(join(data, name), "utf8"))
}

function release(repo: string) {
  local.createLocalRepositoryRelease({
    assets: [{ content: "asset", name: "a.txt" }],
    owner: "alice",
    repo,
    tagName: "v1",
  })
}

beforeEach(() => {
  previousDataDir = process.env.ADRIAN_DATA_DIR
  data = mkdtempSync(join(tmpdir(), "adrian-names-"))
  process.env.ADRIAN_DATA_DIR = data
  process.env.ADRIAN_SESSION_SECRET ||= "test-secret"
})

afterEach(() => {
  rmSync(data, { force: true, recursive: true })
  if (previousDataDir === undefined) delete process.env.ADRIAN_DATA_DIR
  else process.env.ADRIAN_DATA_DIR = previousDataDir
})

it("moves the files of a renamed repository", async () => {
  local.createLocalRepository({ name: "old", owner: "alice", private: true })
  release("old")
  expect(await github.updateGitHubRepositoryMetadata(alice, "alice", "old", { name: "new.name" })).toMatchObject({
    repository: { name: "new.name", private: true },
  })
  expect(local.getLocalRepository("alice", "old")).toBeNull()
  expect(local.getRepositoryReadme("alice", "new.name")?.content).toContain("# old")
  expect(local.listRepositoryReleases("alice", "new.name")[0].assets[0].downloadUrl).toContain("repo=new.name")
  expect(local.readLocalReleaseAsset("alice", "new.name", "v1", "a.txt")?.content.toString()).toBe("asset")
  expect(
    local.writeRepositoryFile({ content: "x", name: "new.name", owner: "alice", path: "x.txt" })
  ).toMatchObject({ status: 200, syncPending: false })

  // The old name is free and starts empty.
  local.createLocalRepository({ autoInit: false, name: "old", owner: "alice" })
  expect(local.getRepositoryCommits("alice", "old")).toEqual([])
  expect(local.listRepositoryReleases("alice", "old")).toEqual([])
})

it("does not rename over another repository", async () => {
  local.createLocalRepository({ name: "one", owner: "alice" })
  local.createLocalRepository({ name: "two", owner: "alice" })
  expect(await github.updateGitHubRepositoryMetadata(alice, "alice", "one", { name: "two" })).toMatchObject({
    repository: null,
    status: 422,
  })
  expect(local.getRepositoryReadme("alice", "one")?.content).toContain("# one")
  expect(local.getRepositoryReadme("alice", "two")?.content).toContain("# two")
})

it("does not give existing files to a new repository", async () => {
  local.createLocalRepository({ name: "kept", owner: "alice", private: true })
  // Older versions renamed the entry without moving the files.
  const entries = readJson("repositories.json")
  entries[0].name = "renamed"
  writeFileSync(join(data, "repositories.json"), JSON.stringify(entries))

  expect(await github.createGitHubRepository(alice, { name: "kept" })).toMatchObject({ repository: null, status: 422 })
  local.createLocalRepository({ name: "source", owner: "alice" })
  expect(await github.forkGitHubRepository(alice, "alice", "source", "kept")).toMatchObject({ repository: null })
  // Renaming it back finds the files again.
  await github.updateGitHubRepositoryMetadata(alice, "alice", "renamed", { name: "kept" })
  expect(local.getRepositoryReadme("alice", "kept")?.content).toContain("# kept")
})

it("deletes releases with their repository", () => {
  local.createLocalRepository({ name: "demo", owner: "alice", private: true })
  release("demo")
  const releases = join(data, "releases/alice/demo")
  const saved = join(data, "saved")
  renameSync(releases, saved)
  mkdirSync(releases)
  local.deleteLocalRepository("alice", "demo")
  expect(existsSync(releases)).toBe(false)
  // Older versions left them behind.
  renameSync(saved, releases)
  local.createLocalRepository({ name: "demo", owner: "alice" })
  expect(local.listRepositoryReleases("alice", "demo")).toEqual([])
})

it("accepts only existing branches as the default branch", async () => {
  const repo = local.createLocalRepository({ name: "demo", owner: "alice" })
  const change = (default_branch: string) =>
    github.updateGitHubRepositoryMetadata(alice, "alice", "demo", { default_branch })
  execFileSync("git", ["update-ref", "refs/heads/feature/x", "main"], { cwd: repo.barePath })
  execFileSync("git", ["update-ref", "refs/heads/--quiet", "main"], { cwd: repo.barePath })
  for (const branch of ["none", "main^{commit}", "--quiet", "../main"]) {
    expect(await change(branch)).toMatchObject({ repository: null, status: 422 })
  }
  expect(await change("feature/x")).toMatchObject({ repository: { default_branch: "feature/x" } })
  expect(await change("feature/x")).toMatchObject({ repository: { default_branch: "feature/x" } })
})

it("ignores stored entries whose names are not valid, and keeps them", async () => {
  local.createLocalRepository({ name: "hidden", owner: "bob", private: true })
  const entries = [
    { ...readJson("repositories.json")[0], name: "../bob/hidden", owner: "alice", private: false },
    { ...readJson("repositories.json")[0], name: "repo", owner: "../repos/bob", private: false },
    ...readJson("repositories.json"),
  ]
  writeFileSync(join(data, "repositories.json"), JSON.stringify(entries))

  expect(local.listLocalRepositories().map((repo) => repo.name)).toEqual(["hidden"])
  expect(local.getLocalRepository("alice", "../bob/hidden")).toBeNull()
  expect(() => local.deleteLocalRepository("alice", "../bob/hidden")).toThrow()
  await expect(
    github.updateGitHubRepositoryMetadata(alice, "alice", "../bob/hidden", { name: "mine" })
  ).rejects.toThrow()
  expect(local.getRepositoryReadme("bob", "hidden")).not.toBeNull()
  local.createLocalRepository({ name: "other", owner: "alice" })
  expect(readJson("repositories.json")).toHaveLength(4)
})

it("ignores stored users whose names are not valid", () => {
  createLocalUser({ password: "password-alice", username: "alice" })
  const users = readJson("users.json")
  writeFileSync(join(data, "users.json"), JSON.stringify([...users, { ...users[0], username: "../alice" }]))
  expect(verifyLocalUserPassword("alice", "password-alice")).not.toBeNull()
  expect(verifyLocalUserPassword("../alice", "password-alice")).toBeNull()
  expect(getLocalUserByUsername("../alice")).toBeNull()
  expect(decodeSessionCookie(encodeSessionCookie(alice))?.login).toBe("alice")
  expect(decodeSessionCookie(encodeSessionCookie(user("../alice")))).toBeNull()
})

it("does not pass a deleted user's files to the next user with the name", () => {
  const register = () => createLocalUser({ password: "password-alice", username: "alice" })
  register()
  mkdirSync(join(data, "avatars"))
  writeFileSync(join(data, "avatars/alice.json"), "{}")
  addNotification("alice", {
    reason: "star",
    repositoryFullName: "alice/hidden",
    repositoryUrl: "/alice/hidden",
    subjectTitle: "x",
    subjectType: "Repository",
    url: "/alice/hidden",
  })
  expect(getUserNotifications("alice")).toHaveLength(1)
  deleteLocalUser("alice")
  register()
  expect(getUserNotifications("alice")).toEqual([])
  expect(existsSync(join(data, "avatars/alice.json"))).toBe(false)
})

it("refuses release tags that are not directory names", () => {
  local.createLocalRepository({ name: "demo", owner: "alice" })
  for (const tagName of [".", ".."]) {
    expect(() => local.createLocalRepositoryRelease({ owner: "alice", repo: "demo", tagName })).toThrow()
  }
})

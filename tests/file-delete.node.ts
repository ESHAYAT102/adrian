import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  createLocalRepository,
  deleteLocalRepositoryFile,
  getRepositoryReadme,
  writeRepositoryFile,
} from "../lib/local-git"

test("deletion rejects a stale view and publishes a real commit for the current blob", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "adrian-file-delete-"))
  const previousDataDir = process.env.ADRIAN_DATA_DIR
  process.env.ADRIAN_DATA_DIR = dataDir
  try {
    const owner = "reviewer"
    const name = "example"
    const repo = createLocalRepository({ owner, name })
    const before = getRepositoryReadme(owner, name)
    assert.ok(before)

    writeRepositoryFile({ owner, name, path: "keep.txt", content: "keep me" })
    writeRepositoryFile({ owner, name, path: before.path, sha: before.sha, content: "new version" })
    const current = getRepositoryReadme(owner, name)
    assert.ok(current)

    const input = { path: current.path, message: "Delete README", sha: current.sha }
    assert.equal(deleteLocalRepositoryFile(owner, name, { ...input, sha: before.sha }).status, 409)
    assert.equal(deleteLocalRepositoryFile(owner, name, { ...input, branch: "other" }).status, 422)
    assert.deepEqual(getRepositoryReadme(owner, name), current)

    const result = deleteLocalRepositoryFile(owner, name, input)
    assert.ok("commit" in result && result.commit)
    assert.equal(getRepositoryReadme(owner, name), null)
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: repo.barePath,
      encoding: "utf8",
    }).trim()
    assert.equal(git("rev-parse", "refs/heads/main"), result.commit.sha)
    assert.equal(git("diff-tree", "--no-commit-id", "--name-status", "-r", result.commit.sha), "D\tREADME.md")
    assert.equal(git("show", "main:keep.txt"), "keep me")
  } finally {
    if (previousDataDir === undefined) delete process.env.ADRIAN_DATA_DIR
    else process.env.ADRIAN_DATA_DIR = previousDataDir
    rmSync(dataDir, { force: true, recursive: true })
  }
})

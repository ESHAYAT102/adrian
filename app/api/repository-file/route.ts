import { NextResponse } from "next/server"

import {
  deleteGitHubRepositoryFile,
  updateGitHubRepositoryFile,
} from "@/lib/github"
import { getSessionUser } from "@/lib/session"

export const runtime = "nodejs"

function required(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0") && !!value.trim()
}

async function changeFile(request: Request, action: "write" | "delete") {
  const sessionUser = await getSessionUser()
  if (!sessionUser) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }

  const body = await request.json().catch(() => null)
  const { owner, repo, path, branch, message, sha, content } = body ?? {}
  if (
    !required(owner) ||
    !required(repo) ||
    !required(path) ||
    !required(message) ||
    (branch !== undefined && !required(branch)) ||
    ((action === "delete" || sha !== undefined) && !required(sha)) ||
    (action === "write" && (typeof content !== "string" || content.includes("\0")))
  ) {
    return NextResponse.json({ error: "validation_failed" }, { status: 422 })
  }

  const input = { branch, message, path, sha }
  const result = action === "write"
    ? await updateGitHubRepositoryFile(sessionUser, owner, repo, { ...input, content })
    : await deleteGitHubRepositoryFile(sessionUser, owner, repo, input)
  const { status, ...response } = result
  return NextResponse.json(response, { status })
}

export function PATCH(request: Request) {
  return changeFile(request, "write")
}

export function DELETE(request: Request) {
  return changeFile(request, "delete")
}

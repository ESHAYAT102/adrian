import { extname } from "node:path"
import { NextResponse } from "next/server"

import { readRepositoryBlob } from "@/lib/local-git"
import { getVisibleRepository, USER_CONTENT_HEADERS } from "@/lib/repository-access"
import { getSessionUser } from "@/lib/session"

export const runtime = "nodejs"

const CONTENT_TYPES: Record<string, string> = {
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".mp4": "video/mp4",
  ".ogg": "video/ogg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webm": "video/webm",
  ".webp": "image/webp",
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const owner = searchParams.get("owner")?.trim()
  const repo = searchParams.get("repo")?.trim()
  const path = searchParams.get("path")
  const branch = searchParams.get("branch") || undefined

  if (!owner || !repo || !path) {
    return NextResponse.json({ error: "missing_params" }, { status: 400 })
  }

  if (!getVisibleRepository(owner, repo, await getSessionUser())) {
    return NextResponse.json({ error: "not_found" }, { status: 404 })
  }

  const safePath = path.split("/").filter((part) => part && part !== ".")
  if (safePath.length === 0 || safePath.some((part) => part === ".." || part.toLowerCase() === ".git")) {
    return NextResponse.json({ error: "invalid_path" }, { status: 400 })
  }

  const content = readRepositoryBlob(owner, repo, safePath.join("/"), branch)
  if (!content) {
    return NextResponse.json({ error: "not_found" }, { status: 404 })
  }

  const mediaType = CONTENT_TYPES[extname(path).toLowerCase()]
  const headers = new Headers({
    ...USER_CONTENT_HEADERS,
    "Content-Type": mediaType ?? "application/octet-stream",
  })
  if (!mediaType) headers.set("Content-Disposition", "attachment")
  // Browsers cannot play a video opened on its own in a sandbox, and with
  // nosniff a video type cannot run scripts.
  if (mediaType?.startsWith("video/")) headers.delete("Content-Security-Policy")
  return new NextResponse(new Uint8Array(content), { headers })
}

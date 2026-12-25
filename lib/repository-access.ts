import { isAdminUser } from "@/lib/admin"
import { getAdminUsername } from "@/lib/admin-store"
import { getLocalRepository, type LocalRepositoryMetadata } from "@/lib/local-git"

type Viewer = { login?: string | null } | null | undefined

// Private repositories are visible to their owner and the admin only.
export function canViewRepository(
  repository: Pick<LocalRepositoryMetadata, "owner" | "private">,
  viewer: Viewer
) {
  return (
    !repository.private ||
    viewer?.login === repository.owner ||
    isAdminUser(viewer, getAdminUsername())
  )
}

// A repository the viewer may not see looks the same as a missing one.
export function getVisibleRepository(owner: string, name: string, viewer: Viewer) {
  const repository = getLocalRepository(owner, name)
  return repository && canViewRepository(repository, viewer) ? repository : null
}

// For files supplied by users. They must never run scripts on this origin or
// stay in a cache, since a repository can become private at any time.
export const USER_CONTENT_HEADERS = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy":
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
  "X-Content-Type-Options": "nosniff",
}

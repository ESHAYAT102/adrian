export function encodeGitHubPath(path: string) {
  return path.split("/").filter(Boolean).map(encodeURIComponent).join("/")
}

// The path comes last so the URL still ends with the file extension, which
// decides whether Markdown shows an image or a video.
export function buildRepositoryMediaUrl({
  branch,
  owner,
  path,
  repo,
}: {
  branch?: string
  owner: string
  path: string
  repo: string
}) {
  const query = new URLSearchParams({ owner, repo })
  if (branch) query.set("branch", branch)
  query.set("path", path)
  return `/api/repository-media?${query}`
}

export function buildRequestedGitHubUrl({
  branch,
  commit,
  discussion,
  issue,
  path,
  pr,
  repo,
  tab,
  username,
}: {
  branch?: string
  commit?: string
  discussion?: string
  issue?: string
  path?: string
  pr?: string
  repo: string
  tab?: string
  username: string
}) {
  const base = `https://github.com/${encodeURIComponent(username)}/${encodeURIComponent(repo)}`
  const ref = commit?.trim() || branch?.trim()

  if (issue) return `${base}/issues/${encodeURIComponent(issue)}`
  if (pr) return `${base}/pull/${encodeURIComponent(pr)}`
  if (discussion) return `${base}/discussions/${encodeURIComponent(discussion)}`

  if (path?.trim()) {
    const encodedRef = encodeURIComponent(ref || "HEAD")
    return `${base}/blob/${encodedRef}/${encodeGitHubPath(path)}`
  }

  if (tab === "commits") {
    return ref
      ? `${base}/commits/${encodeURIComponent(ref)}`
      : `${base}/commits`
  }
  if (tab === "issues") return `${base}/issues`
  if (tab === "pulls") return `${base}/pulls`
  if (tab === "discussions") return `${base}/discussions`
  if (tab === "releases") return `${base}/releases`
  if (ref) return `${base}/tree/${encodeURIComponent(ref)}`

  return base
}

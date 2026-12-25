import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { getDataDir } from "@/lib/local-git"

// Values that were published with earlier versions. Anyone can sign in as any
// user on a server that uses one of them.
const PUBLISHED_SECRETS = new Set([
  "adrian-local-docker-secret-change-me",
  "adrian-local-development-secret",
  "your_nextauth_secret",
])

let cached: { path: string; secret: string } | null = null
let warned = false

function usable(value: string | undefined) {
  const secret = value?.trim()
  if (!secret) return null
  if (!PUBLISHED_SECRETS.has(secret)) return secret
  if (!warned) {
    warned = true
    console.warn(
      "[adrian] ADRIAN_SESSION_SECRET is a published default and is ignored. Remove it, or set your own: openssl rand -hex 32"
    )
  }
  return null
}

// Earlier versions stored a generated secret here.
function readSecretFromEnvFile() {
  const path = join(process.cwd(), ".env")
  if (!existsSync(path)) return null
  const match = readFileSync(path, "utf8").match(/^\s*ADRIAN_SESSION_SECRET=(.*)$/m)
  return usable(match?.[1].trim().replace(/^["']|["']$/g, ""))
}

function readOrCreateStoredSecret() {
  const path = join(getDataDir(), "session-secret")
  if (cached?.path === path) return cached.secret
  try {
    mkdirSync(getDataDir(), { recursive: true })
    try {
      writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      chmodSync(path, 0o600)
    }
    const secret = usable(readFileSync(path, "utf8"))
    if (!secret) throw new Error("the file has no usable secret")
    cached = { path, secret }
    return secret
  } catch (error) {
    throw new Error(
      `[adrian] No session secret: cannot use ${path} (${(error as Error).message}). ` +
        "Make the data directory writable, or set ADRIAN_SESSION_SECRET to the output of: openssl rand -hex 32"
    )
  }
}

// Next.js keeps running when a start-up hook throws, so stop it here.
export function prepareSessionSecret() {
  try {
    getSessionSecret()
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}

export function getSessionSecret() {
  return usable(process.env.ADRIAN_SESSION_SECRET) ?? readSecretFromEnvFile() ?? readOrCreateStoredSecret()
}

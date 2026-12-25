// Prepares the session secret before the first request, so that a server
// without one stops with a clear message.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return
  if (process.env.NEXT_PHASE === "phase-production-build") return
  const { prepareSessionSecret } = await import("@/lib/session-secret")
  prepareSessionSecret()
}

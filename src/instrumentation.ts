// Next.js calls register() once when the server starts. The background loops (fee-growth sampler, board pre-warm) only run in the Node.js runtime.
// The import must sit INSIDE the runtime check (not behind an early return) so the Edge bundle drops it: the loops use node:fs.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { startBackground } = await import("./lib/background");
      startBackground();
    } catch (e) {
      console.error("[lvr-shield] background start failed:", (e as Error).message);
    }
  }
}

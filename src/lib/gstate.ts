// Process-wide singletons. Next.js bundles route handlers, instrumentation and pages separately, so module-level variables are NOT shared between
// them (the same reason cache.ts keeps its store on globalThis). Anything that must be one instance per process lives here.
const g = globalThis as unknown as { __lvrState?: Record<string, unknown> };
export function gstate<T>(key: string, init: () => T): T {
  const all = (g.__lvrState ??= {});
  if (!(key in all)) all[key] = init();
  return all[key] as T;
}

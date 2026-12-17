/**
 * Whether switching to a tab must first ask native to materialize it. The
 * viewport bind and the per-tab event pipe both need a live holder, so a
 * switch materializes when the renderer has no handle yet but native knows the
 * tab, or when native reports the tab as not materialized (a stale handle
 * would otherwise show a dead or blank tab). Materializing a live holder is
 * idempotent; with neither a handle nor native state there is nothing to ask.
 */
export function switchTargetNeedsMaterialize(
  hasHandle: boolean,
  nativeState: { readonly materialized?: boolean } | undefined,
): boolean {
  if (hasHandle) return nativeState?.materialized === false
  return nativeState !== undefined
}

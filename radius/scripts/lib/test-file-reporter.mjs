// A node:test reporter that writes one JSON line per test file: how many of
// its tests passed, failed and were skipped, how long it took, and the names
// of the failures. scripts/run-tests.mjs reads these lines to report per-file
// results. Used beside the normal reporter, never instead of it.

export default async function* fileReporter(source) {
  const files = new Map()
  const entry = (file) => {
    if (!files.has(file)) files.set(file, { file, pass: 0, fail: 0, skip: 0, ms: 0, failures: [] })
    return files.get(file)
  }
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue
    if (!data.file) continue
    const result = entry(data.file)
    if (data.nesting === 0) result.ms += data.details?.duration_ms ?? 0
    // A suite reports once for itself; count only the tests inside it.
    if (data.details?.type === 'suite') continue
    if (data.skip !== undefined || data.todo !== undefined) result.skip++
    else if (type === 'test:pass') result.pass++
    else {
      // A failing parent repeats its children's failure; keep the innermost names.
      if (data.details?.error?.failureType === 'subtestsFailed') continue
      result.fail++
      result.failures.push(data.name)
    }
  }
  for (const result of files.values()) yield `${JSON.stringify({ ...result, ms: Math.round(result.ms) })}\n`
}

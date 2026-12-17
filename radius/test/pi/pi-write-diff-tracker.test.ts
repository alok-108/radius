import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { agentEventToCanonicalRadiusEvents } from '../../../packages/chat-core/src/agent/canonical-radius-events.ts'
import type { AgentToolCallEvent } from '../../../packages/chat-core/src/agent/types.ts'


import {
  capturePiWriteStart,
  enrichPiWriteEndWithPatch,
  PI_WRITE_DIFF_MAX_INPUT_BYTES,
  trackPiWriteDiffForEvent,
} from '../../src/main/lib/agent-runtime/host/pi-write-diff-tracker.ts'
import type { PiRawEvent } from '../../src/main/lib/pi/pi-event-normalizer.ts'

async function withTempCwd(run: (cwd: string) => void | Promise<void>): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), 'radius-pi-write-diff-'))
  try {
    await run(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

function getDetails(raw: PiRawEvent): Record<string, unknown> {
  const result = raw.result as { success?: { details?: Record<string, unknown> } } | undefined
  return result?.success?.details ?? {}
}

test('Pi write diff tracker records new-file unified patches', async () => {
  await withTempCwd((cwd) => {
    const start: PiRawEvent = {
      type: 'tool_execution_start',
      toolCallId: 'write-1',
      toolName: 'write',
      args: {
        path: 'src/new.ts',
        content: 'export const value = 1\n',
      },
    }
    const snapshot = capturePiWriteStart(start, cwd)
    assert.ok(snapshot)
    assert.equal(snapshot.path, 'src/new.ts')
    assert.equal(snapshot.beforeExists, false)

    const enriched = enrichPiWriteEndWithPatch({
      type: 'tool_execution_end',
      toolCallId: 'write-1',
      toolName: 'write',
      result: { success: { content: [{ type: 'text', text: 'Successfully wrote 23 bytes to src/new.ts' }] } },
    }, snapshot)
    const details = getDetails(enriched)

    assert.equal(details.path, 'src/new.ts')
    assert.equal(details.kind, 'add')
    assert.equal(details.newFile, true)
    assert.equal(details.linesAdded, 1)
    assert.equal(details.linesRemoved, 0)
    assert.equal(details.firstChangedLine, 1)
    assert.match(String(details.patch), /diff --git a\/src\/new\.ts b\/src\/new\.ts/)
    assert.match(String(details.patch), /new file mode 100644/)
    assert.match(String(details.patch), /--- \/dev\/null/)
    assert.match(String(details.patch), /\+\+\+ b\/src\/new\.ts/)
    assert.match(String(details.patch), /\+export const value = 1/)
  })
})

test('Pi write diff tracker records overwrite unified patches', async () => {
  await withTempCwd(async (cwd) => {
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/app.ts'), 'const color = "purple"\nconsole.log(color)\n')

    const snapshot = capturePiWriteStart({
      type: 'tool_execution_start',
      toolCallId: 'write-2',
      toolName: 'write',
      args: {
        path: 'src/app.ts',
        content: 'const color = "orange"\nconsole.log(color)\n',
      },
    }, cwd)
    assert.ok(snapshot)
    assert.equal(snapshot.beforeExists, true)

    const enriched = enrichPiWriteEndWithPatch({
      type: 'tool_execution_end',
      toolCallId: 'write-2',
      toolName: 'write',
      result: { success: { content: [{ type: 'text', text: 'Successfully wrote 43 bytes to src/app.ts' }] } },
    }, snapshot)
    const details = getDetails(enriched)

    assert.equal(details.path, 'src/app.ts')
    assert.equal(details.kind, 'modify')
    assert.equal(details.newFile, false)
    assert.equal(details.linesAdded, 1)
    assert.equal(details.linesRemoved, 1)
    assert.equal(details.firstChangedLine, 1)
    assert.match(String(details.patch), /diff --git a\/src\/app\.ts b\/src\/app\.ts/)
    assert.match(String(details.patch), /--- a\/src\/app\.ts/)
    assert.match(String(details.patch), /\+\+\+ b\/src\/app\.ts/)
    assert.match(String(details.patch), /-const color = "purple"/)
    assert.match(String(details.patch), /\+const color = "orange"/)
  })
})

test('Pi write diff tracker preserves final-newline-only writes', async () => {
  await withTempCwd(async (cwd) => {
    await mkdir(join(cwd, 'src'), { recursive: true })

    await writeFile(join(cwd, 'src/add-newline.txt'), 'a')
    const addSnapshot = capturePiWriteStart({
      type: 'tool_execution_start',
      toolCallId: 'write-add-newline',
      toolName: 'write',
      args: { path: 'src/add-newline.txt', content: 'a\n' },
    }, cwd)
    assert.ok(addSnapshot)
    const addDetails = getDetails(enrichPiWriteEndWithPatch({
      type: 'tool_execution_end',
      toolCallId: 'write-add-newline',
      toolName: 'write',
      result: { success: { content: [{ type: 'text', text: 'Successfully wrote 2 bytes to src/add-newline.txt' }] } },
    }, addSnapshot))

    assert.equal(addDetails.linesAdded, 1)
    assert.equal(addDetails.linesRemoved, 1)
    assert.match(String(addDetails.patch), /-a\n\\ No newline at end of file\n\+a/)

    await writeFile(join(cwd, 'src/remove-newline.txt'), 'a\n')
    const removeSnapshot = capturePiWriteStart({
      type: 'tool_execution_start',
      toolCallId: 'write-remove-newline',
      toolName: 'write',
      args: { path: 'src/remove-newline.txt', content: 'a' },
    }, cwd)
    assert.ok(removeSnapshot)
    const removeDetails = getDetails(enrichPiWriteEndWithPatch({
      type: 'tool_execution_end',
      toolCallId: 'write-remove-newline',
      toolName: 'write',
      result: { success: { content: [{ type: 'text', text: 'Successfully wrote 1 byte to src/remove-newline.txt' }] } },
    }, removeSnapshot))

    assert.equal(removeDetails.linesAdded, 1)
    assert.equal(removeDetails.linesRemoved, 1)
    assert.match(String(removeDetails.patch), /-a\n\+a\n\\ No newline at end of file/)
  })
})

test('Pi write diff tracker preserves path when end event omits args', async () => {
  await withTempCwd((cwd) => {
    const snapshot = capturePiWriteStart({
      type: 'tool_execution_start',
      toolCallId: 'write-3',
      toolName: 'write',
      args: { path: 'src/path-only.ts', content: 'x\n' },
    }, cwd)
    assert.ok(snapshot)

    const enriched = enrichPiWriteEndWithPatch({
      type: 'tool_execution_end',
      toolCallId: 'write-3',
      toolName: 'write',
      result: { success: { content: [{ type: 'text', text: 'Successfully wrote 2 bytes to src/path-only.ts' }] } },
    }, snapshot)

    assert.deepEqual(enriched.args, { path: 'src/path-only.ts' })
    assert.equal(getDetails(enriched).path, 'src/path-only.ts')
  })
})

test('Pi write diff tracker owns start/end snapshot bookkeeping', async () => {
  await withTempCwd((cwd) => {
    const snapshots = new Map()
    trackPiWriteDiffForEvent({
      type: 'tool_execution_start',
      toolCallId: 'write-bookkeeping',
      toolName: 'write',
      args: { path: 'src/bookkeeping.ts', content: 'tracked\n' },
    }, cwd, snapshots)

    assert.equal(snapshots.size, 1)

    const enriched = trackPiWriteDiffForEvent({
      type: 'tool_execution_end',
      toolCallId: 'write-bookkeeping',
      toolName: 'write',
      result: { success: { content: [{ type: 'text', text: 'Successfully wrote 8 bytes to src/bookkeeping.ts' }] } },
    }, cwd, snapshots)

    assert.equal(snapshots.size, 0)
    assert.equal(getDetails(enriched).path, 'src/bookkeeping.ts')
    assert.match(String(getDetails(enriched).patch), /\+tracked/)
  })
})

test('Pi write diff tracker skips no-op writes', async () => {
  await withTempCwd(async (cwd) => {
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/noop.ts'), 'same\n')

    const snapshot = capturePiWriteStart({
      type: 'tool_execution_start',
      toolCallId: 'write-noop',
      toolName: 'write',
      args: { path: 'src/noop.ts', content: 'same\n' },
    }, cwd)
    assert.ok(snapshot)

    const end: PiRawEvent = {
      type: 'tool_execution_end',
      toolCallId: 'write-noop',
      toolName: 'write',
      result: { success: { content: [{ type: 'text', text: 'Successfully wrote 5 bytes to src/noop.ts' }] } },
    }
    assert.deepEqual(enrichPiWriteEndWithPatch(end, snapshot), end)
  })
})

test('Pi write diff tracker rejects large, binary, and unsafe writes', async () => {
  await withTempCwd((cwd) => {
    assert.equal(capturePiWriteStart({
      type: 'tool_execution_start',
      toolCallId: 'large',
      toolName: 'write',
      args: { path: 'src/large.ts', content: 'x'.repeat(PI_WRITE_DIFF_MAX_INPUT_BYTES + 1) },
    }, cwd), null)

    assert.equal(capturePiWriteStart({
      type: 'tool_execution_start',
      toolCallId: 'binary',
      toolName: 'write',
      args: { path: 'src/binary.bin', content: 'abc\0def' },
    }, cwd), null)

    assert.equal(capturePiWriteStart({
      type: 'tool_execution_start',
      toolCallId: 'unsafe',
      toolName: 'write',
      args: { path: '../outside.ts', content: 'x\n' },
    }, cwd), null)
  })
})

test('Pi write patches flow into canonical file patch events', async () => {
  await withTempCwd((cwd) => {
    const snapshot = capturePiWriteStart({
      type: 'tool_execution_start',
      toolCallId: 'write-canonical',
      toolName: 'write',
      args: { path: 'src/canonical.ts', content: 'export const canonical = true\n' },
    }, cwd)
    assert.ok(snapshot)

    const enriched = enrichPiWriteEndWithPatch({
      type: 'tool_execution_end',
      toolCallId: 'write-canonical',
      toolName: 'write',
      result: { success: { content: [{ type: 'text', text: 'Successfully wrote 30 bytes to src/canonical.ts' }] } },
    }, snapshot)

    const completedTool: AgentToolCallEvent = {
      type: 'tool_call',
      subtype: 'completed',
      runId: 'pi-run-test',
      callId: 'write-canonical',
      toolName: 'write',
      toolLabel: 'write',
      args: enriched.args as Record<string, unknown>,
      result: enriched.result as AgentToolCallEvent['result'],
      tool: { kind: 'write', protocol: 'native', isExploreLike: false },
    }
    const success = (completedTool.result as { success?: { details?: Record<string, unknown> } } | undefined)?.success
    assert.match(String(success?.details?.patch), /diff --git a\/src\/canonical\.ts b\/src\/canonical\.ts/)

    let seq = 0
    const canonical = agentEventToCanonicalRadiusEvents(completedTool, {
      conversationId: 'conversation-1',
      turnId: 'turn-1',
      runId: 'pi-run-test',
      source: 'pi',
      nextSeq: () => ++seq,
    })

    assert.deepEqual(canonical.map((event) => event.kind), ['tool.completed', 'file.patch.updated'])
    const patchEvent = canonical[1]
    assert.equal((patchEvent.payload.file as { path?: string }).path, 'src/canonical.ts')
    assert.match(String((patchEvent.payload.file as { patch?: string }).patch), /\+export const canonical = true/)
  })
})

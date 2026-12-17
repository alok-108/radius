// Stands in for the app process that owns a worktree job. It starts the job
// the way the app does, records the supervisor's pid and then stays alive, so
// a test can kill it and watch what happens to the job.
//
//   node <tsx flags> windows-job-owner.mjs <config.json>
//
// The config is { rootCode, cwd, supervisorFile }: the script the job runs,
// its working directory and where to write the supervisor's pid.

import { readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'

import { spawnWorktreeProcess } from '../../../src/main/features/worktrees/worktree-setup-process-tree.ts'

const { rootCode, cwd, supervisorFile } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const child = spawnWorktreeProcess(process.execPath, ['-e', rootCode], { cwd, env: process.env })
writeFileSync(supervisorFile, String(child.pid))
child.stdout.resume()
child.stderr.pipe(process.stderr)

// Stands in for the Pi CLI in RPC mode. It appends how it was launched and
// every command it receives to the file named by FAKE_PI_LOG, answers each
// command as a success, and exits when asked for a prompt so the turn ends.
import { appendFileSync } from 'node:fs'
import process from 'node:process'

const logPath = process.env.FAKE_PI_LOG
const log = (entry) => appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
log({ kind: 'launch', execArgv: process.execArgv, argv: process.argv.slice(2) })

let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8')
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    newline = buffer.indexOf('\n')
    if (!line) continue
    const command = JSON.parse(line)
    log({ kind: 'command', command })
    if (command.type === 'prompt') process.exit(0)
    process.stdout.write(`${JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true })}\n`)
  }
})

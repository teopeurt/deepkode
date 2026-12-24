#!/usr/bin/env node
// Set (or reset) the Deepkode owner password: writes a scrypt hash to DEEPKODE_AUTH_FILE (default ./.deepkode-auth.json, mode 600).
// Interactive: the password is read without echo and never appears in argv, env or shell history.
// Piped (automation): the first line of stdin is the password.
// After a reset, restart the engine — that also invalidates every existing session.
import { authFilePath, writeCredential, validatePassword } from './deepkode-auth.js'

function readSecret(prompt) {
  return new Promise((resolve, reject) => {
    const { stdin, stderr } = process
    if (!stdin.isTTY) {
      let buf = ''
      stdin.setEncoding('utf8')
      stdin.on('data', (c) => { buf += c })
      stdin.on('end', () => resolve(buf.split('\n')[0].replace(/\r$/, '')))
      stdin.on('error', reject)
      return
    }
    stderr.write(prompt)
    let value = ''
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n' || c === '\u0004') {
          stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stderr.write('\n'); return resolve(value)
        }
        if (c === '\u0003') { stdin.setRawMode(false); stderr.write('\n'); process.exit(130) }
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1)
        else value += c
      }
    }
    stdin.on('data', onData)
  })
}

const file = authFilePath()
const pw = await readSecret(`New Deepkode password (min 12 chars): `)
const bad = validatePassword(pw)
if (bad) { process.stderr.write(`error: ${bad}\n`); process.exit(1) }
if (process.stdin.isTTY) {
  const again = await readSecret('Repeat password: ')
  if (again !== pw) { process.stderr.write('error: passwords do not match\n'); process.exit(1) }
}
await writeCredential(file, pw)
process.stderr.write(`credential written to ${file} (mode 600). Restart the engine to apply.\n`)

/**
 * dsh-auto-uac elevated broker.
 *
 * Started once through UAC by the Host plugin (see launcher.ps1). Runs with
 * the administrator token and executes PowerShell commands for the plugin's
 * admin_pwsh tool over loopback HTTP with a per-launch Bearer token.
 *
 * Lifecycle: the Host heartbeats GET /health; the broker exits (killing its
 * child process trees) when the Host process dies or heartbeats stop for
 * HEARTBEAT_TIMEOUT_MS. POST /shutdown stops it explicitly.
 *
 * Security posture (documented residual risk): loopback + token keep OTHER
 * users out; any process of the SAME user can call the broker while it runs.
 * This is the accepted trade-off of the "one UAC, then no prompts" feature.
 *
 * Zero dependencies; plain Node ESM. Also runs unelevated (used by tests).
 */

import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'

const HEARTBEAT_TIMEOUT_MS = 90_000
const WATCHDOG_INTERVAL_MS = 10_000
const MAX_BUFFER_CHARS = 8 * 1024 * 1024
const MAX_BODY_BYTES = 1024 * 1024
const AUDIT_MAX_BYTES = 5 * 1024 * 1024

function parseArgs(argv) {
  const args = { dataDir: undefined, parentPid: undefined }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir') args.dataDir = argv[++i]
    else if (argv[i] === '--parent-pid') args.parentPid = Number(argv[++i])
  }
  if (args.dataDir === undefined || !Number.isInteger(args.parentPid)) {
    console.error('usage: broker.js --data-dir <dir> --parent-pid <pid>')
    process.exit(2)
  }
  return args
}

const { dataDir, parentPid } = parseArgs(process.argv.slice(2))
fs.mkdirSync(dataDir, { recursive: true })
const brokerFile = path.join(dataDir, 'broker.json')
const auditFile = path.join(dataDir, 'audit.log')
const token = crypto.randomBytes(24).toString('base64url')
const startedAt = Date.now()
let lastHeartbeat = Date.now()
let elevated = null // resolved asynchronously at startup

/** Resolve pwsh the way dsh-pwsh-local does: explicit path, well-known locations, PATH, 5.1 fallback. */
function resolvePwsh() {
  const candidates = [
    process.env.DSH_AUTO_UAC_PWSH,
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe',
    path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ].filter(value => typeof value === 'string' && value.length > 0)
  for (const candidate of candidates) {
    try { if (fs.statSync(candidate).isFile()) return candidate } catch { /* keep looking */ }
  }
  return 'pwsh.exe'
}
const pwshPath = resolvePwsh()

/** One running or settled command. Buffers are char rings: base advances when the cap drops the head. */
const jobs = new Map()

function appendBuffer(stream, text) {
  stream.text += text
  if (stream.text.length > MAX_BUFFER_CHARS) {
    const drop = stream.text.length - MAX_BUFFER_CHARS
    stream.text = stream.text.slice(drop)
    stream.base += drop
  }
}

function readBuffer(stream, from) {
  const start = Math.max(Number.isInteger(from) ? from : 0, stream.base)
  const offset = start - stream.base
  const text = stream.text.slice(offset)
  return { text, next: stream.base + stream.text.length, lossy: (Number.isInteger(from) ? from : 0) < stream.base }
}

function audit(record) {
  try {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n'
    fs.appendFileSync(auditFile, line)
    const size = fs.statSync(auditFile).size
    if (size > AUDIT_MAX_BYTES) {
      try { fs.unlinkSync(auditFile + '.1') } catch { /* no previous rotation */ }
      fs.renameSync(auditFile, auditFile + '.1')
    }
  } catch { /* audit must never break execution */ }
}

function killTree(child, reason) {
  if (child.exitCode !== null || child.signalCode !== null) return
  execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
}

function startJob(command, cwd) {
  const id = crypto.randomUUID()
  const child = spawn(pwshPath, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    // Pin UTF-8 output first, exactly like the local pwsh executor.
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ${command}`,
  ], {
    cwd,
    env: { ...process.env, NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const job = {
    id, command, cwd, child,
    stdout: { text: '', base: 0 },
    stderr: { text: '', base: 0 },
    done: false, exitCode: null, killed: false, killReason: undefined,
    startedAt: Date.now(),
  }
  jobs.set(id, job)
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => appendBuffer(job.stdout, chunk))
  child.stderr.on('data', chunk => appendBuffer(job.stderr, chunk))
  child.on('error', error => {
    appendBuffer(job.stderr, `broker: failed to start pwsh: ${String(error)}\n`)
    job.done = true
    job.exitCode = null
    job.spawnFailed = true
    audit({ event: 'spawn-failed', command, cwd, error: String(error) })
  })
  child.on('close', code => {
    job.done = true
    job.exitCode = code
    audit({ event: 'exit', command, cwd, exitCode: code, killed: job.killed, reason: job.killReason })
  })
  audit({ event: 'start', command, cwd, pid: child.pid })
  return job
}

let shuttingDown = false
function settleAllAndExit(reason) {
  if (shuttingDown) return
  shuttingDown = true
  for (const job of jobs.values()) {
    if (!job.done) {
      job.killed = true
      job.killReason = reason
      killTree(job.child, reason)
    }
  }
  audit({ event: 'shutdown', reason })
  try {
    const current = JSON.parse(fs.readFileSync(brokerFile, 'utf8'))
    if (current.pid === process.pid) fs.unlinkSync(brokerFile)
  } catch { /* already gone */ }
  server.close()
  // Give taskkill a moment to land before the process exits.
  setTimeout(() => process.exit(0), 500)
}

function parentAlive() {
  try { process.kill(parentPid, 0); return true } catch { return false }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) { resolve({}); return }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) }
    })
    req.on('error', reject)
  })
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    try { sendJson(res, 500, { error: String(error) }) } catch { /* response already started */ }
  })
})

async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (req.headers.authorization !== `Bearer ${token}`) {
    sendJson(res, 401, { error: 'unauthorized' })
    return
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    lastHeartbeat = Date.now()
    sendJson(res, 200, { ok: true, pid: process.pid, elevated, startedAt, jobs: jobs.size, pwshPath })
    return
  }
  if (req.method === 'GET' && url.pathname === '/jobs') {
    sendJson(res, 200, {
      jobs: [...jobs.values()].map(job => ({
        jobId: job.id, command: job.command, cwd: job.cwd, done: job.done,
        exitCode: job.exitCode, killed: job.killed, startedAt: job.startedAt,
      })),
    })
    return
  }
  if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
  const body = await readBody(req)
  if (url.pathname === '/start') {
    if (typeof body.command !== 'string' || body.command.trim().length === 0) {
      sendJson(res, 400, { error: 'command must be a non-empty string' }); return
    }
    const cwd = typeof body.cwd === 'string' && body.cwd.length > 0 ? body.cwd : process.cwd()
    if (!fs.existsSync(cwd)) { sendJson(res, 400, { error: `cwd does not exist: ${cwd}` }); return }
    const job = startJob(body.command, cwd)
    sendJson(res, 200, { jobId: job.id })
    return
  }
  if (url.pathname === '/read') {
    const job = jobs.get(body.jobId)
    if (job === undefined) { sendJson(res, 404, { error: 'unknown job' }); return }
    sendJson(res, 200, {
      stdout: readBuffer(job.stdout, body.stdoutFrom),
      stderr: readBuffer(job.stderr, body.stderrFrom),
      done: job.done, exitCode: job.exitCode, killed: job.killed,
      spawnFailed: job.spawnFailed === true, startedAt: job.startedAt,
    })
    return
  }
  if (url.pathname === '/kill') {
    const job = jobs.get(body.jobId)
    if (job === undefined) { sendJson(res, 404, { error: 'unknown job' }); return }
    if (!job.done) {
      job.killed = true
      job.killReason = typeof body.reason === 'string' ? body.reason : 'killed'
      killTree(job.child, job.killReason)
      audit({ event: 'kill', command: job.command, reason: job.killReason })
    }
    sendJson(res, 200, { ok: true, done: job.done })
    return
  }
  if (url.pathname === '/shutdown') {
    sendJson(res, 200, { ok: true })
    settleAllAndExit(typeof body.reason === 'string' ? body.reason : 'shutdown requested')
    return
  }
  sendJson(res, 404, { error: 'not found' })
}

// Single-instance guard: a live broker from an earlier launch keeps serving.
// Runs BEFORE listening so a duplicate never overwrites the live broker.json.
function probeExisting() {
  return new Promise(resolve => {
    let existing
    try { existing = JSON.parse(fs.readFileSync(brokerFile, 'utf8')) } catch { resolve(false); return }
    if (typeof existing?.port !== 'number' || typeof existing?.token !== 'string') { resolve(false); return }
    const req = http.request({
      host: '127.0.0.1', port: existing.port, path: '/health', method: 'GET',
      headers: { Authorization: `Bearer ${existing.token}` }, timeout: 2000,
    }, res => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on('error', () => resolve(false))
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.end()
  })
}

async function main() {
  if (await probeExisting()) {
    console.error('dsh-auto-uac: another broker is already live; exiting')
    process.exit(0)
  }
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port
    const tmp = brokerFile + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ port, token, pid: process.pid, startedAt }))
    fs.renameSync(tmp, brokerFile)
    audit({ event: 'broker-start', pid: process.pid, parentPid, port })
    // Report the integrity level we actually run under (High = elevated).
    execFile('whoami', ['/groups'], { windowsHide: true }, (error, stdout) => {
      elevated = error === null && typeof stdout === 'string' && stdout.includes('S-1-16-12288')
    })
  })
}

const watchdog = setInterval(() => {
  if (!parentAlive()) { settleAllAndExit('host process exited'); return }
  if (Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT_MS) settleAllAndExit('heartbeat timeout')
}, WATCHDOG_INTERVAL_MS)
watchdog.unref()

process.on('SIGINT', () => settleAllAndExit('SIGINT'))
process.on('SIGTERM', () => settleAllAndExit('SIGTERM'))

main()

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BROKER = path.join(HERE, '..', 'broker.js')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value !== undefined && value !== null && value !== false) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(150)
  }
}

function rpc(info, method, route, body) {
  return fetch(`http://127.0.0.1:${info.port}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${info.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then(async res => ({ status: res.status, value: await res.json().catch(() => null) }))
}

test('broker protocol: auth, exec, exit codes, kill, shutdown', { timeout: 90_000 }, async () => {
  const dataDir = path.join(HERE, '..', 'tmp', `broker-test-${crypto.randomBytes(4).toString('hex')}`)
  fs.mkdirSync(dataDir, { recursive: true })
  let child
  try {
    child = spawn(process.execPath, [BROKER, '--data-dir', dataDir, '--parent-pid', String(process.pid)], {
      stdio: 'ignore',
      windowsHide: true,
    })
    const info = await waitFor(() => {
      try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'broker.json'), 'utf8')) } catch { return null }
    }, 10_000, 'broker.json')
    assert.equal(typeof info.port, 'number')
    assert.equal(typeof info.token, 'string')
    assert.equal(info.pid, child.pid)

    // Auth is required.
    const unauth = await fetch(`http://127.0.0.1:${info.port}/health`)
    assert.equal(unauth.status, 401)

    const health = await rpc(info, 'GET', '/health')
    assert.equal(health.status, 200)
    assert.equal(health.value.ok, true)

    // Exec with stdout + stderr and a clean exit.
    const started = await rpc(info, 'POST', '/start', {
      command: "Write-Output hello; [Console]::Error.Write('warn')",
      cwd: dataDir,
    })
    assert.equal(started.status, 200)
    const jobId = started.value.jobId
    const settled = await waitFor(async () => {
      const read = await rpc(info, 'POST', '/read', { jobId, stdoutFrom: 0, stderrFrom: 0 })
      return read.value.done ? read.value : null
    }, 30_000, 'command settlement')
    assert.equal(settled.exitCode, 0)
    assert.match(settled.stdout.text, /hello/)
    assert.match(settled.stderr.text, /warn/)

    // Incremental reads advance offsets.
    const started2 = await rpc(info, 'POST', '/start', { command: 'Write-Output one; Write-Output two', cwd: dataDir })
    const jobId2 = started2.value.jobId
    const settled2 = await waitFor(async () => {
      const read = await rpc(info, 'POST', '/read', { jobId: jobId2, stdoutFrom: 0, stderrFrom: 0 })
      return read.value.done ? read.value : null
    }, 30_000, 'second command settlement')
    assert.match(settled2.stdout.text, /one[\s\S]*two/)
    const tail = await rpc(info, 'POST', '/read', { jobId: jobId2, stdoutFrom: settled2.stdout.next, stderrFrom: settled2.stderr.next })
    assert.equal(tail.value.stdout.text, '')

    // Nonzero exit is reported, not errored.
    const started3 = await rpc(info, 'POST', '/start', { command: 'exit 7', cwd: dataDir })
    const settled3 = await waitFor(async () => {
      const read = await rpc(info, 'POST', '/read', { jobId: started3.value.jobId, stdoutFrom: 0, stderrFrom: 0 })
      return read.value.done ? read.value : null
    }, 30_000, 'exit-7 settlement')
    assert.equal(settled3.exitCode, 7)
    assert.equal(settled3.killed, false)

    // Kill settles a long command as killed.
    const started4 = await rpc(info, 'POST', '/start', { command: 'Start-Sleep -Seconds 60', cwd: dataDir })
    await sleep(800)
    const killed = await rpc(info, 'POST', '/kill', { jobId: started4.value.jobId, reason: 'test kill' })
    assert.equal(killed.status, 200)
    const settled4 = await waitFor(async () => {
      const read = await rpc(info, 'POST', '/read', { jobId: started4.value.jobId, stdoutFrom: 0, stderrFrom: 0 })
      return read.value.done ? read.value : null
    }, 15_000, 'killed settlement')
    assert.equal(settled4.killed, true)

    // Bad input is rejected.
    const bad = await rpc(info, 'POST', '/start', { command: '   ', cwd: dataDir })
    assert.equal(bad.status, 400)
    const unknown = await rpc(info, 'POST', '/read', { jobId: 'nope' })
    assert.equal(unknown.status, 404)

    // Audit log recorded the runs.
    const audit = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8')
    assert.match(audit, /"event":"start"/)
    assert.match(audit, /"event":"exit"/)

    // Shutdown removes broker.json and exits the process.
    const shutdown = await rpc(info, 'POST', '/shutdown', { reason: 'test done' })
    assert.equal(shutdown.status, 200)
    const exited = await waitFor(() => child.exitCode !== null, 10_000, 'broker exit')
    assert.equal(exited, true)
    assert.equal(fs.existsSync(path.join(dataDir, 'broker.json')), false)
  } finally {
    if (child !== undefined && child.exitCode === null) {
      child.kill()
      await sleep(500)
    }
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('broker exits when the parent process is gone', { timeout: 30_000 }, async () => {
  const dataDir = path.join(HERE, '..', 'tmp', `broker-orphan-${crypto.randomBytes(4).toString('hex')}`)
  fs.mkdirSync(dataDir, { recursive: true })
  // A parent pid that does not exist: the watchdog must settle within one interval.
  let child
  try {
    child = spawn(process.execPath, [BROKER, '--data-dir', dataDir, '--parent-pid', '999999999'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    const exited = await waitFor(() => child.exitCode !== null, 20_000, 'orphan broker exit')
    assert.equal(exited, true)
    assert.equal(fs.existsSync(path.join(dataDir, 'broker.json')), false)
  } finally {
    if (child !== undefined && child.exitCode === null) child.kill()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

/**
 * dsh-auto-uac Host plugin.
 *
 * Owns the elevation switch (General Settings row, next to the default
 * permission row), the one-UAC broker lifecycle, and the admin_pwsh tool.
 * admin_pwsh mirrors dsh-tool-pwsh's parameter surface and result semantics;
 * commands execute in the elevated broker instead of ctx.shell, so no DSH
 * file sandbox applies to them. The tool is registered only while the broker
 * is live, and every call still passes the session tool pipeline (including
 * Auto review when selected).
 *
 * Zero runtime dependencies; plain Node ESM.
 */

import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { renderResult, renderPromoted, ringDelta, parseExitStatus } from './render.js'

export const name = 'auto-uac'
export const inject = ['tools', 'webServer', 'workingDirectory', 'systemPrompt']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const HEARTBEAT_INTERVAL_MS = 20_000
const READY_TIMEOUT_MS = 180_000
const POLL_INTERVAL_MS = 400

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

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
  return 'powershell.exe'
}

function resolveWorkdir(modelWorkdir, sessionCwd) {
  if (modelWorkdir === undefined) return sessionCwd
  if (sessionCwd !== undefined && !path.isAbsolute(modelWorkdir)) return path.resolve(sessionCwd, modelWorkdir)
  return modelWorkdir
}

function toolAborted() {
  const error = new Error('tool call aborted')
  error.name = 'AbortError'
  return error
}

function validateArgs(args) {
  if (typeof args.command !== 'string' || args.command.trim().length === 0) {
    throw new Error('invalid command: expected a non-empty string')
  }
  if (args.description !== undefined && (typeof args.description !== 'string' || args.description.trim().length === 0)) {
    throw new Error('invalid description: expected a non-empty string')
  }
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new Error(`invalid timeoutMs: expected a positive number, got ${JSON.stringify(args.timeoutMs)}`)
  }
}

function clampTimeout(value) {
  return Math.min(Math.max(Math.round(value ?? DEFAULT_TIMEOUT_MS), 1), MAX_TIMEOUT_MS)
}

const TOOL_DESCRIPTION = 'Execute a PowerShell command (`pwsh -Command`) with administrator privileges and return its stdout/stderr. '
  + 'Requires the dsh-auto-uac elevation switch (Settings) to be on; each call runs in a fresh elevated pwsh process through the local broker, '
  + 'and no DSH file sandbox applies to it. Prefer the ordinary pwsh tool unless administrator privileges are genuinely required. '
  + 'Each call runs in a fresh process; pass `workdir` instead of using `cd`. Paths use native Windows form (`C:\\...`); read environment variables with `$env:NAME`. '
  + 'Long output is truncated to its tail. On Windows a force-killed command settles as `[exit code: 1]` without a signal marker — treat it as an interruption, not a command failure. '
  + 'Provide `description` before `command` in the arguments. '
  + 'Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. '
  + 'Do not assign to automatic variables such as `$HOME`; variable names are case-insensitive, so `$home` is the same read-only variable.'

export function apply(ctx) {
  const dataDir = process.env.LOCALAPPDATA !== undefined && process.env.LOCALAPPDATA !== ''
    ? path.join(process.env.LOCALAPPDATA, 'dsh-auto-uac')
    : path.join(os.homedir(), '.dsh-auto-uac')
  fs.mkdirSync(dataDir, { recursive: true })
  const stateFile = path.join(dataDir, 'state.json')
  const brokerFile = path.join(dataDir, 'broker.json')
  const launcherFile = path.join(dataDir, 'launcher.ps1')
  const pwshPath = resolvePwsh()

  const S = {
    state: 'off', // off | starting | on | error
    error: null,
    broker: null, // { port, token, pid }
    toolDispose: null,
    heartbeat: null,
    heartbeatFailures: 0,
    startAbort: null,
    disposed: false,
  }

  function persist(enabled) {
    try { fs.writeFileSync(stateFile, JSON.stringify({ enabled })) } catch (error) {
      ctx.logger.warn(`auto-uac: cannot persist switch state: ${String(error)}`)
    }
  }
  function readPersisted() {
    try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')).enabled === true } catch { return false }
  }

  function rpc(method, route, body, broker = S.broker, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      if (broker === null) { reject(new Error('elevation broker is not running')); return }
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const req = http.request({
        host: '127.0.0.1', port: broker.port, path: route, method,
        headers: {
          Authorization: `Bearer ${broker.token}`,
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: timeoutMs,
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let value
          try { value = JSON.parse(text) } catch { value = { raw: text } }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(value)
          else reject(new Error(value?.error ?? `broker ${route} failed: HTTP ${res.statusCode}`))
        })
      })
      req.on('error', reject)
      req.on('timeout', () => { req.destroy(new Error(`broker ${route} timed out`)) })
      if (payload !== undefined) req.write(payload)
      req.end()
    })
  }

  function readBrokerFile() {
    try {
      const value = JSON.parse(fs.readFileSync(brokerFile, 'utf8'))
      if (typeof value?.port === 'number' && typeof value?.token === 'string' && typeof value?.pid === 'number') return value
    } catch { /* absent or malformed */ }
    return null
  }

  async function probeBroker(candidate) {
    try {
      const health = await rpc('GET', '/health', undefined, candidate, 2500)
      return health?.ok === true ? { port: candidate.port, token: candidate.token, pid: candidate.pid } : null
    } catch { return null }
  }

  function stateView() {
    return {
      state: S.state,
      error: S.error,
      pid: S.broker?.pid ?? null,
      tool: S.toolDispose !== null,
      persistedEnabled: readPersisted(),
    }
  }

  // ---- tool registration -------------------------------------------------

  function unregisterTool() {
    if (S.toolDispose !== null) {
      const dispose = S.toolDispose
      S.toolDispose = null
      try { dispose() } catch (error) { ctx.logger.warn(`auto-uac: tool unregister failed: ${String(error)}`) }
    }
  }

  function registerTool() {
    unregisterTool()
    if (S.state !== 'on' || S.disposed) return
    S.toolDispose = ctx.tools.register(buildTool(ctx.get('jobs')))
  }

  function buildTool(jobs) {
    const background = jobs !== undefined
    const promote = background

    /** Poll one broker job into a DSH job handle; resolves the outcome on settlement. */
    function brokerJobHooks(job, exec, brokerJobIdPromise) {
      let brokerJobId
      let outFrom = 0
      let errFrom = 0
      let settled = false
      let cancelReason
      let timer
      let resolveDone
      const done = new Promise(resolve => { resolveDone = resolve })
      const finish = outcome => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearInterval(timer)
        resolveDone(outcome)
      }
      const poll = async () => {
        if (settled || brokerJobId === undefined) return
        try {
          const read = await rpc('POST', '/read', { jobId: brokerJobId, stdoutFrom: outFrom, stderrFrom: errFrom })
          if (read.stdout.text.length > 0) { job.append(read.stdout.text, { channel: 'stdout' }); outFrom = read.stdout.next }
          if (read.stderr.text.length > 0) { job.append(read.stderr.text, { channel: 'stderr' }); errFrom = read.stderr.next }
          if (read.done) {
            finish(read.spawnFailed
              ? { status: 'failed', detail: 'pwsh spawn failed in the elevation broker' }
              : read.killed
                ? { status: 'killed', detail: cancelReason ?? 'killed' }
                : { status: 'completed', detail: `exit code: ${read.exitCode ?? 0}`, exitCode: read.exitCode ?? 0 })
          }
        } catch (error) {
          finish({ status: 'failed', detail: String(error) })
        }
      }
      brokerJobIdPromise.then(id => {
        brokerJobId = id
        if (cancelReason !== undefined) {
          void rpc('POST', '/kill', { jobId: id, reason: cancelReason }).catch(() => {})
        }
        void poll()
        timer = setInterval(() => void poll(), POLL_INTERVAL_MS)
      }, error => {
        finish({ status: 'failed', detail: String(error) })
      })
      return {
        done,
        cancel: reason => {
          cancelReason = reason
          if (brokerJobId !== undefined) void rpc('POST', '/kill', { jobId: brokerJobId, reason }).catch(() => {})
        },
      }
    }

    function startDshJob(args, exec, workdir, attached) {
      let hooks
      const startPromise = rpc('POST', '/start', { command: args.command, cwd: workdir }).then(value => value.jobId)
      const id = jobs.start({
        kind: 'admin-pwsh',
        label: args.command,
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(attached ? { attached: true } : {}),
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        ...(exec.agent !== undefined ? { owner: exec.agent.id } : {}),
        run: job => {
          hooks = brokerJobHooks(job, exec, startPromise)
          return hooks
        },
      })
      return { id, startPromise, hooks: () => hooks }
    }

    async function finalForeground(brokerJobId, workdir, timeoutMs, stopped) {
      const read = await rpc('POST', '/read', { jobId: brokerJobId, stdoutFrom: 0, stderrFrom: 0 })
      return {
        kind: 'foreground',
        cwd: workdir,
        exitCode: read.exitCode,
        signal: null,
        timedOut: false,
        aborted: false,
        timeoutMs,
        stdout: { text: read.stdout.text, truncated: read.stdout.lossy },
        stderr: { text: read.stderr.text, truncated: read.stderr.lossy },
        ...(stopped !== undefined ? { stopped } : {}),
      }
    }

    async function waitOnJob(attached, exec, workdir, timeoutMs) {
      const owner = exec.agent?.id
      let view
      try {
        view = await jobs.wait(attached.id, timeoutMs, owner, exec.signal)
      } catch {
        jobs.kill(attached.id, owner, 'tool call aborted')
        const settled = await jobs.wait(attached.id, timeoutMs, owner)
        if (settled.status !== 'running' && settled.status !== 'stopping') jobs.remove(attached.id, owner)
        throw toolAborted()
      }
      if (view.status === 'running' || view.status === 'stopping') {
        const brokerJobId = await Promise.race([
          attached.startPromise,
          new Promise(resolve => setTimeout(() => resolve(undefined), 100)),
        ])
        if (brokerJobId === undefined) {
          // Preparation never published a broker job: nothing to keep running.
          jobs.kill(attached.id, owner, 'timed out during preparation')
          const settled = await jobs.wait(attached.id, timeoutMs, owner)
          if (settled.status !== 'running' && settled.status !== 'stopping') jobs.remove(attached.id, owner)
          return {
            kind: 'foreground', cwd: workdir, exitCode: null, signal: null,
            timedOut: true, aborted: false, timeoutMs,
            stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false },
          }
        }
        jobs.detach(attached.id, owner)
        const read = jobs.read(attached.id, owner)
        let output = ringDelta(read.chunks)
        if (read.lossy) output += `${output.length > 0 && !output.endsWith('\n') ? '\n' : ''}[some output was dropped from memory; full output: (unavailable)]`
        return { kind: 'promoted', cwd: workdir, jobId: attached.id, timeoutMs, output }
      }
      jobs.remove(attached.id, owner)
      const brokerJobId = await attached.startPromise
      const stopped = view.status === 'killed' ? (view.detail ?? 'killed') : undefined
      return finalForeground(brokerJobId, workdir, timeoutMs, stopped)
    }

    async function directForeground(args, exec, workdir, timeoutMs) {
      const { jobId } = await rpc('POST', '/start', { command: args.command, cwd: workdir })
      const deadline = Date.now() + timeoutMs
      let stdout = ''
      let stderr = ''
      let outFrom = 0
      let errFrom = 0
      let truncated = false
      for (;;) {
        if (exec.signal.aborted) {
          await rpc('POST', '/kill', { jobId, reason: 'tool call aborted' }).catch(() => {})
          throw toolAborted()
        }
        const read = await rpc('POST', '/read', { jobId, stdoutFrom: outFrom, stderrFrom: errFrom })
        stdout += read.stdout.text; outFrom = read.stdout.next
        stderr += read.stderr.text; errFrom = read.stderr.next
        truncated = truncated || read.stdout.lossy || read.stderr.lossy
        if (read.done) {
          return {
            kind: 'foreground', cwd: workdir, exitCode: read.exitCode, signal: null,
            timedOut: false, aborted: false, timeoutMs,
            stdout: { text: stdout, truncated }, stderr: { text: stderr, truncated },
          }
        }
        if (Date.now() >= deadline) {
          await rpc('POST', '/kill', { jobId, reason: 'timed out' }).catch(() => {})
          // Drain until the killed process settles (bounded).
          for (let i = 0; i < 20; i++) {
            const tail = await rpc('POST', '/read', { jobId, stdoutFrom: outFrom, stderrFrom: errFrom }).catch(() => null)
            if (tail === null) break
            stdout += tail.stdout.text; outFrom = tail.stdout.next
            stderr += tail.stderr.text; errFrom = tail.stderr.next
            if (tail.done) break
            await new Promise(resolve => setTimeout(resolve, 250))
          }
          return {
            kind: 'foreground', cwd: workdir, exitCode: null, signal: null,
            timedOut: true, aborted: false, timeoutMs,
            stdout: { text: stdout, truncated }, stderr: { text: stderr, truncated },
          }
        }
        await new Promise(resolve => setTimeout(resolve, 300))
      }
    }

    return {
      name: 'admin_pwsh',
      description: TOOL_DESCRIPTION,
      parameters: {
        description: {
          type: 'string',
          description: 'Clear, concise description of what this command does in active voice, '
            + '5-10 words (shown in the UI). Examples: "ls" → "List files in current directory"; '
            + '"git status" → "Show working tree status"; "Get-Process" → "List running processes".',
        },
        command: { type: 'string', required: true, description: 'The PowerShell command to execute as administrator.' },
        timeoutMs: {
          type: 'number',
          description: promote
            ? 'Timeout in milliseconds (default 120000, cap 600000); on expiry the command moves to the background as a job instead of being killed.'
            : 'Timeout in milliseconds (default 120000, cap 600000); the command is killed on expiry.',
        },
        workdir: { type: 'string', description: 'Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.' },
        ...(background ? {
          run_in_background: { type: 'boolean', description: 'Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies.' },
        } : {}),
        required: ['description', 'command'],
      },
      output: {
        schema: {
          oneOf: [
            {
              type: 'object', additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'background' },
                jobId: { type: 'string', required: true },
                cwd: { type: 'string', required: true },
              },
            },
            {
              type: 'object', additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'promoted' },
                cwd: { type: 'string', required: true },
                jobId: { type: 'string', required: true },
                timeoutMs: { type: 'number', required: true },
                output: { type: 'string', required: true },
              },
            },
            {
              type: 'object', additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'foreground' },
                cwd: { type: 'string', required: true },
                exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
                signal: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                timedOut: { type: 'boolean', required: true },
                aborted: { type: 'boolean', required: true },
                stopped: { type: 'string' },
                timeoutMs: { type: 'number', required: true },
                stdout: {
                  type: 'object', additionalProperties: false, required: true,
                  properties: {
                    text: { type: 'string', required: true },
                    truncated: { type: 'boolean', required: true },
                    spillPath: { type: 'string' },
                  },
                },
                stderr: {
                  type: 'object', additionalProperties: false, required: true,
                  properties: {
                    text: { type: 'string', required: true },
                    truncated: { type: 'boolean', required: true },
                    spillPath: { type: 'string' },
                  },
                },
              },
            },
          ],
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.kind === 'background'
            ? `started background job ${value.jobId}`
            : value.kind === 'promoted'
              ? renderPromoted(value)
              : renderResult(value),
        }],
        presentationMeta: (_args, value) => ({ cwd: value.cwd }),
      },
      async execute(args, exec) {
        validateArgs(args)
        if (S.state !== 'on' || S.broker === null) {
          throw new Error('admin elevation is off; ask the user to enable the dsh-auto-uac switch in Settings (a one-time UAC confirmation).')
        }
        const presets = ctx.get('permissionPresets')
        if (presets !== undefined && exec.agent !== undefined && presets.current(exec.agent.session) === 'read-only') {
          throw new Error('admin_pwsh is not available in read-only sessions; ask the user to switch the session permission preset first.')
        }
        if (args.run_in_background === true && !background) {
          throw new Error('background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs')
        }
        const sessionCwd = exec.agent === undefined ? process.cwd() : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
        const workdir = resolveWorkdir(args.workdir, sessionCwd) ?? process.cwd()
        const timeoutMs = clampTimeout(args.timeoutMs)
        if (args.run_in_background === true) {
          if (exec.signal.aborted) throw toolAborted()
          const started = startDshJob(args, exec, workdir, false)
          return { kind: 'background', jobId: started.id, cwd: workdir }
        }
        if (jobs !== undefined && promote) {
          let attached
          try { attached = startDshJob(args, exec, workdir, true) } catch (error) {
            ctx.logger.warn(`auto-uac: job registration refused, running foreground with timeout kill instead: ${String(error)}`)
          }
          if (attached !== undefined) return waitOnJob(attached, exec, workdir, timeoutMs)
        }
        return directForeground(args, exec, workdir, timeoutMs)
      },
      presentCall: args => {
        if (args.run_in_background === true) {
          return {
            card: 'generic', title: args.command, kind: 'execute', rawInput: args.command,
            ...(args.description !== undefined ? { content: [{ type: 'text', text: args.description }] } : {}),
          }
        }
        return {
          card: 'terminal', title: args.command,
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.workdir !== undefined ? { cwd: args.workdir } : {}),
        }
      },
      presentResult: (args, result) => {
        const block = result.content.length === 1 ? result.content[0] : undefined
        if (block === undefined || block.type !== 'text') return undefined
        const raw = block.text
        const isBackground = typeof args === 'object' && args !== null && args.run_in_background === true
        const isPromoted = result.value?.kind === 'promoted'
        if (isBackground || isPromoted || result.isError) {
          return { card: 'generic', content: [{ type: 'text', text: `\`\`\`console\n${raw.replace(/\n+$/, '')}\n\`\`\`` }] }
        }
        const { body, ...exit } = parseExitStatus(raw)
        return { card: 'terminal', output: body, ...exit }
      },
      guidance: {
        section: 'tool:admin-pwsh',
        order: 'TOOL_PWSH',
        text: 'admin_pwsh runs elevated as administrator through the dsh-auto-uac broker; prefer pwsh unless administrator privileges are required. '
          + 'Non-zero exits are reported as `[exit code: N]` markers; investigate failures before moving on. '
          + 'On Windows a killed process settles as `[exit code: 1]` without a signal marker; treat a bare exit 1 after an interruption as a termination, not a command failure.',
      },
    }
  }

  // ---- broker lifecycle --------------------------------------------------

  function stopHeartbeat() {
    if (S.heartbeat !== null) { clearInterval(S.heartbeat); S.heartbeat = null }
    S.heartbeatFailures = 0
  }

  function startHeartbeat() {
    stopHeartbeat()
    S.heartbeat = setInterval(() => {
      rpc('GET', '/health').then(() => { S.heartbeatFailures = 0 }, () => {
        S.heartbeatFailures += 1
        if (S.heartbeatFailures >= 2) loseBroker('elevation broker lost (process exited or stopped responding); turn the switch off and on again to restart it (one UAC).')
      })
    }, HEARTBEAT_INTERVAL_MS)
  }

  function finishEnable(broker) {
    S.broker = broker
    S.state = 'on'
    S.error = null
    S.startAbort = null
    registerTool()
    startHeartbeat()
    ctx.logger.info(`auto-uac: elevation broker ready (pid ${broker.pid})`)
  }

  function loseBroker(message) {
    stopHeartbeat()
    unregisterTool()
    S.broker = null
    S.state = 'error'
    S.error = message
    ctx.logger.warn(`auto-uac: ${message}`)
  }

  async function enable() {
    if (S.disposed || S.state === 'on' || S.state === 'starting') return stateView()
    persist(true)
    S.state = 'starting'
    S.error = null
    // Reconnect path: a live broker from this DSH run needs no new UAC.
    const existing = readBrokerFile()
    if (existing !== null) {
      const live = await probeBroker(existing)
      if (live !== null && !S.disposed && S.state === 'starting') {
        finishEnable(live)
        return stateView()
      }
    }
    const abort = { cancelled: false }
    S.startAbort = abort
    const launchStartedAt = Date.now()
    try {
      const launcher = [
        "$ErrorActionPreference = 'Stop'",
        "$env:ELECTRON_RUN_AS_NODE = '1'",
        `& ${psQuote(process.execPath)} ${psQuote(path.join(HERE, 'broker.js'))} '--data-dir' ${psQuote(dataDir)} '--parent-pid' ${process.pid}`,
      ].join('\r\n')
      fs.writeFileSync(launcherFile, launcher)
      const startCmd = `Start-Process -FilePath ${psQuote(pwshPath)} -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${psQuote(launcherFile)}`
      const outer = spawn(pwshPath, ['-NoProfile', '-Command', startCmd], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      let outerErr = ''
      outer.stderr.setEncoding('utf8')
      outer.stderr.on('data', chunk => { outerErr += chunk })
      outer.on('close', code => {
        if (code !== 0 && S.state === 'starting' && S.startAbort === abort && !abort.cancelled) {
          abort.cancelled = true
          persist(false)
          S.state = 'error'
          S.error = `UAC launch failed (exit ${code}): ${outerErr.trim() || 'the elevation prompt was cancelled or blocked'}`
          S.startAbort = null
        }
      })
      outer.on('error', error => {
        if (S.state === 'starting' && S.startAbort === abort && !abort.cancelled) {
          abort.cancelled = true
          persist(false)
          S.state = 'error'
          S.error = `UAC launch failed: ${String(error)}`
          S.startAbort = null
        }
      })
    } catch (error) {
      persist(false)
      S.state = 'error'
      S.error = `UAC launch failed: ${String(error)}`
      S.startAbort = null
      return stateView()
    }
    // Poll for the broker the elevated launcher starts; the user may take a
    // while to answer the UAC prompt.
    void (async () => {
      const deadline = Date.now() + READY_TIMEOUT_MS
      while (!abort.cancelled && !S.disposed && S.state === 'starting' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 500))
        const candidate = readBrokerFile()
        if (candidate === null || candidate.startedAt < launchStartedAt - 2000) continue
        const live = await probeBroker(candidate)
        if (live !== null && !abort.cancelled && !S.disposed && S.state === 'starting') {
          finishEnable(live)
          return
        }
      }
      if (!abort.cancelled && !S.disposed && S.state === 'starting') {
        persist(false)
        S.state = 'error'
        S.error = 'timed out waiting for the UAC confirmation; turn the switch on again to retry.'
        S.startAbort = null
      }
    })()
    return stateView()
  }

  async function disable() {
    if (S.startAbort !== null) S.startAbort.cancelled = true
    S.startAbort = null
    persist(false)
    stopHeartbeat()
    unregisterTool()
    const broker = S.broker
    S.broker = null
    S.state = 'off'
    S.error = null
    if (broker !== null) {
      await rpc('POST', '/shutdown', { reason: 'switch turned off' }, broker, 3000).catch(() => {})
      try {
        const current = readBrokerFile()
        if (current !== null && current.pid === broker.pid) fs.unlinkSync(brokerFile)
      } catch { /* broker removes it itself */ }
    }
    return stateView()
  }

  // ---- HTTP routes for the settings switch -------------------------------

  function routeJson(res, status, value) {
    const body = JSON.stringify(value)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(body)
  }

  const routes = [
    ctx.webServer.register({
      kind: 'exact', path: '/admin-uac/state', auth: 'required',
      handler: (_req, res) => { routeJson(res, 200, stateView()) },
    }),
    ctx.webServer.register({
      kind: 'exact', path: '/admin-uac/enable', auth: 'required',
      handler: async (_req, res) => { routeJson(res, 200, await enable()) },
    }),
    ctx.webServer.register({
      kind: 'exact', path: '/admin-uac/disable', auth: 'required',
      handler: async (_req, res) => { routeJson(res, 200, await disable()) },
    }),
  ]

  // Rebuild the tool when the job registry loads or unloads while enabled:
  // with jobs it advertises run_in_background; without them it is foreground-only.
  ctx.inject(['jobs'], (jobCtx) => {
    if (S.state === 'on') registerTool()
    jobCtx.effect(() => () => {
      if (S.state === 'on' && !S.disposed) registerTool()
    })
  })

  ctx.effect(() => () => {
    S.disposed = true
    if (S.startAbort !== null) S.startAbort.cancelled = true
    stopHeartbeat()
    unregisterTool()
    for (const dispose of routes) dispose()
    const broker = S.broker
    S.broker = null
    if (broker !== null) void rpc('POST', '/shutdown', { reason: 'plugin unloaded' }, broker, 2000).catch(() => {})
  }, 'auto-uac lifecycle')

  if (readPersisted()) void enable()
}

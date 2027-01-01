/**
 * dsh-auto-uac Host plugin.
 *
 * Owns the per-session elevation switch (compact toggle in the composer tool
 * row, default off), the one-UAC broker lifecycle, and the admin_pwsh tool.
 * admin_pwsh mirrors dsh-tool-pwsh's parameter surface and result semantics;
 * commands execute in the elevated broker instead of ctx.shell, so no DSH
 * file sandbox applies to them. Elevation is isolated per session: a call
 * from a session whose switch is off asks the user through the standard
 * approval seam (allow once / enable for this session / reject). The broker
 * lives while any session switch is on or a one-shot command still runs.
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
import { OUTPUT_SCHEMA } from './schema.js'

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

/** Plain Node runtime for the broker: explicit override, bundled DSH runtime Node, then PATH. */
function resolveNode() {
  const candidates = [process.env.DSH_AUTO_UAC_NODE]
  const runtimesDir = path.join(os.homedir(), '.dsh', 'dsh-runtimes')
  try {
    for (const entry of fs.readdirSync(runtimesDir)) {
      candidates.push(path.join(runtimesDir, entry, 'dependencies', 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node'))
    }
  } catch { /* no bundled runtimes directory */ }
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue
    try { if (fs.statSync(candidate).isFile()) return candidate } catch { /* keep looking */ }
  }
  return 'node' // launcher pwsh resolves it through PATH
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
  + 'Elevation is per session (Admin toggle in the composer tool row, default off); while off, the call asks the user to approve elevation once or enable it for the session. Each call runs in a fresh elevated pwsh process through the local broker, '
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
  const brokerFile = path.join(dataDir, 'broker.json')
  const launcherFile = path.join(dataDir, 'launcher.ps1')
  const pwshPath = resolvePwsh()
  const nodePath = resolveNode()

  const S = {
    state: 'off', // broker: off | starting | on | error
    error: null,
    broker: null, // { port, token, pid }
    sessions: new Set(), // sessionIds whose per-session admin switch is on
    transient: 0, // approved one-shot commands still needing the broker
    toolDispose: null,
    heartbeat: null,
    heartbeatFailures: 0,
    startAbort: null,
    startPromise: null,
    disposed: false,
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

  function stateView(sessionId) {
    return {
      session: sessionId ?? null,
      enabled: sessionId !== undefined && S.sessions.has(sessionId),
      state: S.state,
      error: S.error,
      pid: S.broker?.pid ?? null,
      tool: S.toolDispose !== null,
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
    if (S.disposed) return
    try {
      S.toolDispose = ctx.tools.register(buildTool(ctx.get('jobs')))
    } catch (error) {
      // A registration refusal must never crash the host; the tool stays absent.
      ctx.logger.error(`auto-uac: tool registration failed: ${String(error)}`)
    }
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

    function startDshJob(args, exec, workdir, attached, onSettle) {
      let hooks
      const startPromise = rpc('POST', '/start', { command: args.command, cwd: workdir }).then(value => value.jobId)
      let id
      try {
        id = jobs.start({
          kind: 'admin-pwsh',
          label: args.command,
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(attached ? { attached: true } : {}),
          toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
          ...(exec.agent !== undefined ? { owner: exec.agent.id } : {}),
          run: job => {
            hooks = brokerJobHooks(job, exec, startPromise)
            if (onSettle !== undefined) void hooks.done.then(onSettle)
            return hooks
          },
        })
      } catch (error) {
        // Admission refused: do not leave an untracked elevated command running.
        void startPromise.then(jobId => rpc('POST', '/kill', { jobId, reason: 'job admission refused' }).catch(() => {}), () => {})
        throw error
      }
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
          type: 'string', required: true,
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
      },
      output: {
        schema: OUTPUT_SCHEMA,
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
        const session = exec.agent?.session
        const sessionId = session?.id
        if (sessionId === undefined) {
          throw new Error('admin_pwsh requires a calling session; it cannot run agent-less.')
        }
        const presets = ctx.get('permissionPresets')
        if (presets !== undefined && presets.current(session) === 'read-only') {
          throw new Error('admin_pwsh is not available in read-only sessions; ask the user to switch the session permission preset first.')
        }
        if (args.run_in_background === true && !background) {
          throw new Error('background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs')
        }
        // Per-session isolation: a session whose switch is off must ask the user
        // through the same approval seam as ordinary command review. The UI
        // offers allow-once and enable-for-this-session; enabling flips the
        // session flag before the answer lands, so re-check it afterwards.
        let transient = false
        if (!S.sessions.has(sessionId)) {
          const approval = ctx.get('approval')
          if (approval === undefined) {
            throw new Error('admin elevation is off for this session and no approval service is composed; ask the user to enable the Admin toggle in the composer tool row.')
          }
          const outcome = await approval.request({
            agent: exec.agent,
            toolName: 'admin_pwsh',
            callId: exec.callId,
            reason: `run as administrator: ${args.command}`,
            displayReason: {
              en: `Run this command as administrator? Allow once, or enable admin elevation for this session. Command: ${args.command}`,
              zh: `以管理员身份执行该命令？可提权一次，或在本会话开启管理员权限。命令：${args.command}`,
            },
            signal: exec.signal,
          })
          if (outcome === 'rejected') {
            throw new Error('the user rejected admin elevation for this command; do not retry it elevated — use pwsh or ask the user.')
          }
          if (outcome === 'cancelled') {
            exec.signal?.throwIfAborted?.()
            throw toolAborted()
          }
          if (outcome !== 'allowed-once') {
            throw new Error('admin elevation approval is unavailable (no answerer); ask the user to enable the Admin toggle in the composer tool row.')
          }
          transient = !S.sessions.has(sessionId)
        }
        const sessionCwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
        const workdir = resolveWorkdir(args.workdir, sessionCwd) ?? process.cwd()
        const timeoutMs = clampTimeout(args.timeoutMs)
        if (transient) S.transient += 1
        let released = false
        const release = () => {
          if (transient && !released) { released = true; S.transient -= 1; maybeShutdown() }
        }
        try {
          await ensureBroker()
          if (args.run_in_background === true) {
            if (exec.signal.aborted) throw toolAborted()
            const started = startDshJob(args, exec, workdir, false, release)
            return { kind: 'background', jobId: started.id, cwd: workdir }
          }
          if (jobs !== undefined && promote) {
            let attached
            try { attached = startDshJob(args, exec, workdir, true) } catch (error) {
              ctx.logger.warn(`auto-uac: job registration refused, running foreground with timeout kill instead: ${String(error)}`)
            }
            if (attached !== undefined) {
              const result = await waitOnJob(attached, exec, workdir, timeoutMs)
              // Reclaim only after the final foreground read; a promoted job
              // keeps running in the background, so release on its settlement.
              if (result.kind === 'promoted') {
                const hooks = attached.hooks()
                if (hooks !== undefined) void hooks.done.then(release)
                else release()
              } else {
                release()
              }
              return result
            }
          }
          const result = await directForeground(args, exec, workdir, timeoutMs)
          release()
          return result
        } catch (error) {
          release()
          throw error
        }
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
          + 'Elevation is per session: the Admin toggle in the composer tool row enables it for that session only (default off); while off, a call asks the user to approve elevation once or enable it for the session. '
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
        if (S.heartbeatFailures >= 2) loseBroker('elevation broker lost (process exited or stopped responding); turn the Admin toggle off and on again to restart it (one UAC).')
      })
    }, HEARTBEAT_INTERVAL_MS)
  }

  function loseBroker(message) {
    stopHeartbeat()
    S.broker = null
    S.state = 'error'
    S.error = message
    ctx.logger.warn(`auto-uac: ${message}`)
  }

  function cancelStart() {
    if (S.startAbort !== null) S.startAbort.cancelled = true
    S.startAbort = null
  }

  /** Start (or reconnect) the one elevated broker; concurrent callers share one UAC. */
  function ensureBroker() {
    if (S.disposed) return Promise.reject(new Error('auto-uac plugin unloaded'))
    if (S.state === 'on' && S.broker !== null) return Promise.resolve(S.broker)
    if (S.startPromise !== null) return S.startPromise
    S.state = 'starting'
    S.error = null
    const abort = { cancelled: false }
    S.startAbort = abort
    const launchStartedAt = Date.now()
    const promise = new Promise((resolve, reject) => {
      const settle = () => {
        if (S.startPromise === promise) S.startPromise = null
        if (S.startAbort === abort) S.startAbort = null
      }
      const fail = message => {
        settle()
        if (S.state === 'starting') { S.state = 'error'; S.error = message }
        reject(new Error(message))
      }
      const succeed = broker => {
        if (abort.cancelled || S.disposed) { settle(); reject(new Error('elevation start cancelled')); return }
        settle()
        S.broker = broker
        S.state = 'on'
        S.error = null
        startHeartbeat()
        ctx.logger.info(`auto-uac: elevation broker ready (pid ${broker.pid})`)
        resolve(broker)
      }
      void (async () => {
        // Reconnect path: a live broker from this DSH run needs no new UAC.
        const existing = readBrokerFile()
        if (existing !== null) {
          const live = await probeBroker(existing)
          if (live !== null) { succeed(live); return }
        }
        try {
          const launcher = [
            "$ErrorActionPreference = 'Stop'",
            `& ${psQuote(nodePath)} ${psQuote(path.join(HERE, 'broker.js'))} '--data-dir' ${psQuote(dataDir)} '--parent-pid' ${process.pid}`,
          ].join('\r\n')
          fs.writeFileSync(launcherFile, launcher)
          const startCmd = `Start-Process -FilePath ${psQuote(pwshPath)} -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${psQuote(launcherFile)}`
          const outer = spawn(pwshPath, ['-NoProfile', '-Command', startCmd], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
          let outerErr = ''
          outer.stderr.setEncoding('utf8')
          outer.stderr.on('data', chunk => { outerErr += chunk })
          outer.on('close', code => {
            if (code !== 0 && !abort.cancelled && S.state === 'starting') fail(`UAC launch failed (exit ${code}): ${outerErr.trim() || 'the elevation prompt was cancelled or blocked'}`)
          })
          outer.on('error', error => {
            if (!abort.cancelled && S.state === 'starting') fail(`UAC launch failed: ${String(error)}`)
          })
        } catch (error) {
          fail(`UAC launch failed: ${String(error)}`)
          return
        }
        // Poll for the broker the elevated launcher starts; the user may take a
        // while to answer the UAC prompt.
        const deadline = Date.now() + READY_TIMEOUT_MS
        while (!abort.cancelled && !S.disposed && S.state === 'starting' && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 500))
          const candidate = readBrokerFile()
          if (candidate === null || candidate.startedAt < launchStartedAt - 2000) continue
          const live = await probeBroker(candidate)
          if (live !== null) { succeed(live); return }
        }
        if (abort.cancelled || S.disposed) {
          settle()
          if (S.state === 'starting') S.state = 'off'
          reject(new Error('elevation start cancelled'))
          return
        }
        if (S.state === 'starting') fail('timed out waiting for the UAC confirmation; try again.')
      })()
    })
    S.startPromise = promise
    return promise
  }

  async function shutdownBroker(reason) {
    stopHeartbeat()
    const broker = S.broker
    S.broker = null
    S.state = 'off'
    S.error = null
    if (broker !== null) {
      await rpc('POST', '/shutdown', { reason }, broker, 3000).catch(() => {})
      try {
        const current = readBrokerFile()
        if (current !== null && current.pid === broker.pid) fs.unlinkSync(brokerFile)
      } catch { /* broker removes it itself */ }
    }
  }

  /** Stop the broker when no session switch and no one-shot command needs it. */
  function maybeShutdown() {
    if (S.sessions.size > 0 || S.transient > 0 || S.disposed) return
    if (S.state === 'starting') {
      cancelStart()
      S.startPromise = null
      S.state = 'off'
      return
    }
    if (S.state === 'on') void shutdownBroker('no session needs elevation any more')
  }

  function enableSession(sessionId) {
    S.sessions.add(sessionId)
    ensureBroker().catch(error => ctx.logger.warn(`auto-uac: ${String(error)}`))
    return stateView(sessionId)
  }

  function disableSession(sessionId) {
    S.sessions.delete(sessionId)
    maybeShutdown()
    return stateView(sessionId)
  }

  // ---- HTTP routes for the elevation switch ------------------------------

  function routeJson(res, status, value) {
    const body = JSON.stringify(value)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(body)
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', chunk => {
        size += chunk.length
        if (size > 64 * 1024) { reject(new Error('body too large')); req.destroy(); return }
        chunks.push(chunk)
      })
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch { resolve({}) }
      })
      req.on('error', reject)
    })
  }

  const routes = [
    ctx.webServer.register({
      kind: 'exact', path: '/admin-uac/state', auth: 'required',
      handler: (req, res) => {
        const session = new URL(req.url, 'http://localhost').searchParams.get('session') ?? undefined
        routeJson(res, 200, stateView(session))
      },
    }),
    ctx.webServer.register({
      kind: 'exact', path: '/admin-uac/enable', auth: 'required',
      handler: async (req, res) => {
        const body = await readBody(req)
        if (typeof body.session !== 'string' || body.session.length === 0) { routeJson(res, 400, { error: 'session required' }); return }
        routeJson(res, 200, enableSession(body.session))
      },
    }),
    ctx.webServer.register({
      kind: 'exact', path: '/admin-uac/disable', auth: 'required',
      handler: async (req, res) => {
        const body = await readBody(req)
        if (typeof body.session !== 'string' || body.session.length === 0) { routeJson(res, 400, { error: 'session required' }); return }
        routeJson(res, 200, disableSession(body.session))
      },
    }),
  ]

  // Rebuild the tool when the job registry loads or unloads: with jobs it
  // advertises run_in_background; without them it is foreground-only. The tool
  // stays registered regardless of broker state so off-session calls can ask
  // the user for elevation.
  ctx.inject(['jobs'], (jobCtx) => {
    registerTool()
    jobCtx.effect(() => () => {
      if (!S.disposed) registerTool()
    })
  })

  ctx.effect(() => () => {
    S.disposed = true
    cancelStart()
    stopHeartbeat()
    unregisterTool()
    for (const dispose of routes) dispose()
    const broker = S.broker
    S.broker = null
    if (broker !== null) void rpc('POST', '/shutdown', { reason: 'plugin unloaded' }, broker, 2000).catch(() => {})
  }, 'auto-uac lifecycle')

  registerTool()
}

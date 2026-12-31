/**
 * Model-facing result rendering for admin_pwsh — mirrors dsh-tool-pwsh's
 * renderer (stdout, marked stderr section, truncation notices, exit markers)
 * without the sandbox markers: broker execution is never confined by DSH.
 * Pure functions; shared by the Host plugin and the tests.
 */

/** Append the truncation notice to a stream's text (broker keeps no spill file). */
export function streamText(output) {
  if (!output.truncated) return output.text
  return `${output.text}\n[output truncated; full output: ${output.spillPath ?? '(unavailable)'}]`
}

/**
 * Shape one finished run into the text the model sees, matching pwsh:
 * a clean exit (0, no signal) produces no marker; the exit marker stays last.
 */
export function renderResult(result) {
  const out = streamText(result.stdout)
  const err = streamText(result.stderr)

  let body = out
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (body.length === 0) body = '(no output)'

  const markers = []
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`)
  if (result.stopped !== undefined) markers.push(`[stopped: ${result.stopped}]`)
  if (result.signal !== null && result.signal !== undefined) {
    markers.push(`[killed by signal: ${result.signal}]`)
  } else if (result.exitCode !== 0) {
    markers.push(`[exit code: ${result.exitCode}]`)
  }
  if (markers.length === 0) return body
  if (!body.endsWith('\n')) body += '\n'
  return body + markers.join('\n')
}

/** Shape a foreground call that stopped waiting: output so far + still-running marker. */
export function renderPromoted(promoted) {
  const body = promoted.output.length > 0
    ? promoted.output.endsWith('\n') ? promoted.output : `${promoted.output}\n`
    : ''
  return `${body}[still running after ${promoted.timeoutMs}ms; moved to background job ${promoted.jobId}]`
}

/** Render one consuming job read: stdout chunks, then stderr in one marked section. */
export function ringDelta(chunks) {
  const out = chunks.filter(chunk => chunk.channel !== 'stderr').map(chunk => chunk.text).join('')
  const err = chunks.filter(chunk => chunk.channel === 'stderr').map(chunk => chunk.text).join('')
  const separator = out.length > 0 && !out.endsWith('\n') ? '\n' : ''
  return out + (err.length > 0 ? `${separator}[stderr]\n${err}` : '')
}

/**
 * Parse the trailing exit-status marker the way dsh-shell's parseExitStatus
 * does for the terminal card: the marker leaves the output body and becomes
 * the card's exit pill. Only the final marker line is consumed.
 */
export function parseExitStatus(text) {
  const signalMatch = text.match(/\[killed by signal: ([^\]\n]+)\]\s*$/)
  if (signalMatch !== null) {
    return { body: text.slice(0, signalMatch.index).replace(/\n+$/, ''), signal: signalMatch[1] }
  }
  const exitMatch = text.match(/\[exit code: (-?\d+)\]\s*$/)
  if (exitMatch !== null) {
    return { body: text.slice(0, exitMatch.index).replace(/\n+$/, ''), exitCode: Number(exitMatch[1]) }
  }
  return { body: text }
}

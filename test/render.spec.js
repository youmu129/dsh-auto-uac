import test from 'node:test'
import assert from 'node:assert/strict'
import { renderResult, renderPromoted, ringDelta, parseExitStatus, streamText } from '../render.js'

test('clean exit produces no marker', () => {
  const text = renderResult({
    exitCode: 0, signal: null, timedOut: false, timeoutMs: 1000,
    stdout: { text: 'hello\n', truncated: false }, stderr: { text: '', truncated: false },
  })
  assert.equal(text, 'hello\n')
})

test('nonzero exit appends the exit marker last', () => {
  const text = renderResult({
    exitCode: 3, signal: null, timedOut: false, timeoutMs: 1000,
    stdout: { text: 'out', truncated: false }, stderr: { text: 'bad\n', truncated: false },
  })
  assert.equal(text, 'out\n[stderr]\nbad\n[exit code: 3]')
})

test('empty output renders (no output)', () => {
  const text = renderResult({
    exitCode: 0, signal: null, timedOut: false, timeoutMs: 1000,
    stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false },
  })
  assert.equal(text, '(no output)')
})

test('timeout and stopped markers precede the exit marker', () => {
  const text = renderResult({
    exitCode: 1, signal: null, timedOut: true, stopped: 'job killed', timeoutMs: 500,
    stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false },
  })
  assert.equal(text, '(no output)\n[timed out after 500ms]\n[stopped: job killed]\n[exit code: 1]')
})

test('truncation notice names the unavailable spill', () => {
  assert.equal(
    streamText({ text: 'tail', truncated: true }),
    'tail\n[output truncated; full output: (unavailable)]',
  )
})

test('promoted rendering matches pwsh', () => {
  assert.equal(
    renderPromoted({ jobId: 'admin-pwsh-1', timeoutMs: 120000, output: 'partial' }),
    'partial\n[still running after 120000ms; moved to background job admin-pwsh-1]',
  )
  assert.equal(
    renderPromoted({ jobId: 'j', timeoutMs: 5, output: '' }),
    '[still running after 5ms; moved to background job j]',
  )
})

test('ringDelta groups stderr after stdout', () => {
  assert.equal(
    ringDelta([
      { at: 0, text: 'a', channel: 'stdout' },
      { at: 1, text: 'e', channel: 'stderr' },
      { at: 2, text: 'b', channel: 'stdout' },
    ]),
    'ab\n[stderr]\ne',
  )
})

test('parseExitStatus extracts the trailing marker', () => {
  assert.deepEqual(parseExitStatus('out\n[exit code: 2]'), { body: 'out', exitCode: 2 })
  assert.deepEqual(parseExitStatus('out\n[killed by signal: SIGTERM]'), { body: 'out', signal: 'SIGTERM' })
  assert.deepEqual(parseExitStatus('plain'), { body: 'plain' })
  assert.deepEqual(parseExitStatus('[exit code: 1]'), { body: '', exitCode: 1 })
})

/**
 * Model-facing output schema for admin_pwsh, written in the JSON Schema
 * subset dsh-tools' assertSupportedJsonSchema accepts (type/oneOf/
 * properties/required/additionalProperties/items/enum/const + annotations).
 *
 * Unlike the ergonomic parameter spec dialect (per-property `required: true`,
 * which defineTool converts), output.schema is asserted RAW at registration:
 * `required` must be a string array on the object node, and oneOf nodes carry
 * no sibling constraint keywords. Keeping the schema in this subset lets
 * ctx.tools.register accept it without defineTool.
 */

const STREAM_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['text', 'truncated'],
  properties: {
    text: { type: 'string' },
    truncated: { type: 'boolean' },
    spillPath: { type: 'string' },
  },
}

export const OUTPUT_SCHEMA = {
  oneOf: [
    {
      type: 'object', additionalProperties: false,
      required: ['kind', 'jobId', 'cwd'],
      properties: {
        kind: { type: 'string', const: 'background' },
        jobId: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
    {
      type: 'object', additionalProperties: false,
      required: ['kind', 'cwd', 'jobId', 'timeoutMs', 'output'],
      properties: {
        kind: { type: 'string', const: 'promoted' },
        cwd: { type: 'string' },
        jobId: { type: 'string' },
        timeoutMs: { type: 'number' },
        output: { type: 'string' },
      },
    },
    {
      type: 'object', additionalProperties: false,
      required: ['kind', 'cwd', 'exitCode', 'signal', 'timedOut', 'aborted', 'timeoutMs', 'stdout', 'stderr'],
      properties: {
        kind: { type: 'string', const: 'foreground' },
        cwd: { type: 'string' },
        exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
        signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        timedOut: { type: 'boolean' },
        aborted: { type: 'boolean' },
        stopped: { type: 'string' },
        timeoutMs: { type: 'number' },
        stdout: STREAM_SCHEMA,
        stderr: STREAM_SCHEMA,
      },
    },
  ],
}

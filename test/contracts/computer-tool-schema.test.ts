import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import { jsonSchemaToTs, renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'
import { BROWSER_TOOLS } from '../../packages/dsh-px-computer/src/browser'
import { INSTANCE_TOOLS } from '../../packages/dsh-px-computer/src/instances'
import { TOOL_OUTPUT_SCHEMA } from '../../packages/dsh-px-computer/src/runtime'
import { enforceToolBounds, nativeToolParameters } from '../../packages/dsh-px-computer/src/tool-schema'

test('all browser and isolated-instance arguments remain discoverable through the pinned native PTC renderer', () => {
  const require = createRequire(import.meta.url)
  const native = JSON.parse(readFileSync(require.resolve('@deepseek-ai/dsh-tools/package.json'), 'utf8'))
  const pin = JSON.parse(readFileSync('config/native-pack.json', 'utf8'))
  assert.equal(native.version, pin.hostVersion)
  const schemas = [...BROWSER_TOOLS, ...INSTANCE_TOOLS].map((tool) => {
    const original = structuredClone(tool.parameters)
    const parameters = nativeToolParameters(tool.parameters)
    assertSupportedJsonSchema(parameters)
    assert.notEqual(jsonSchemaToTs(parameters), 'unknown', tool.name)
    assert.deepEqual(tool.parameters, original, 'upstream constraints must not be mutated')
    return { name: tool.name, description: tool.description, parameters, output: TOOL_OUTPUT_SCHEMA }
  })
  const sdk = renderToolsSdk(schemas as any)
  assert.match(sdk, /computer_instance_input: \{/)
  assert.match(sdk, /dx\?: number/)
  assert.match(sdk, /dy\?: number/)
  assert.match(sdk, /duration_ms: number/)
  assert.match(sdk, /buttons\?:/)
  assert.match(sdk, /browser_navigate: \{/)
  assert.match(sdk, /minimum=10, maximum=10000/)
})

test('native schema adaptation retains numeric, array and text limits before execution', () => {
  const schema = (name: string) => INSTANCE_TOOLS.find((tool) => tool.name === name)!.parameters
  assert.throws(
    () => enforceToolBounds(schema('computer_instance_input'), { dx: 10001 }),
    /dx.*maximum=10000/
  )
  assert.throws(
    () => enforceToolBounds(schema('computer_instance_input'), { duration_ms: 10001 }),
    /maximum=10000/
  )
  assert.throws(() => enforceToolBounds(schema('computer_instance_input'), { duration_ms: 9 }), /minimum=10/)
  assert.throws(
    () => enforceToolBounds(schema('computer_instance_input'), { keys: Array(9).fill('W') }),
    /maxItems=8/
  )
  assert.throws(
    () =>
      enforceToolBounds(schema('computer_instance_input'), { buttons: ['left', 'right', 'middle', 'left'] }),
    /maxItems=3/
  )
  assert.throws(
    () => enforceToolBounds(schema('computer_instance_input'), { text: 'a'.repeat(1025) }),
    /maxLength=1024/
  )
  assert.doesNotThrow(() =>
    enforceToolBounds(schema('computer_instance_input'), { dx: -10000, dy: 10000, duration_ms: 10000 })
  )
  const text = { type: 'object', properties: { action: { type: 'string', maxLength: 3 } } }
  assert.doesNotThrow(() => enforceToolBounds(text, { action: '😀中文' }))
  assert.throws(() => enforceToolBounds(text, { action: '😀中文长' }), /maxLength=3/)
})

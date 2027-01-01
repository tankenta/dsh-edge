import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toAsciiBundle } from '../scripts/ascii-bundle.mjs'

const evaluate = async source => (await import(`data:text/javascript,${encodeURIComponent(source)}`)).default

test('an escaped bundle is ASCII and behaves the same', async () => {
  const source = [
    'const raw = String.raw`a\\n — ${1 + 1} 「😀」`',
    'const plain = `é ${"—"} 😀`',
    'const found = "x「y😀z".match(/[「」]y(😀)/u)[1]',
    'const split = "a、b。c".split(/[、。]/)',
    'const 名前 = { "キー": "\\\\—" }',
    'export default [raw, plain, found, split, 名前]',
  ].join('\n')
  const output = toAsciiBundle(source)
  assert.match(output, /^[\0-\x7f]*$/)
  assert.deepEqual(await evaluate(output), await evaluate(source))
})

test('ASCII source is returned unchanged', () => {
  assert.equal(toAsciiBundle('export default 1'), 'export default 1')
})

test('text that cannot be escaped safely fails the build', () => {
  assert.throws(() => toAsciiBundle('const tag = s => s.raw[0]; export default tag`—`'), /other than String\.raw/)
  assert.throws(() => toAsciiBundle('export default /\\—/'), /after a backslash/)
})

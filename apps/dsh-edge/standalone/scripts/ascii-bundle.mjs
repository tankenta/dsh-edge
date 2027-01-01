import { parse } from 'acorn'

const NON_ASCII = /[^\0-\x7f]/gu

/**
 * Rewrite a bundle so that it holds ASCII only, without changing what it does.
 * V8 stores source text at one byte per character only while every character
 * fits in Latin-1. A single other character doubles the memory the whole bundle
 * takes, and esbuild leaves some in regular expressions and tagged templates.
 * @param {string} source JavaScript module source.
 * @returns {string} Equivalent source in ASCII.
 */
export function toAsciiBundle(source) {
  if (source.search(NON_ASCII) === -1) return source
  const raw = rawTemplateRanges(source)
  let range = 0
  const output = source.replace(NON_ASCII, (character, offset) => {
    while (range < raw.length && raw[range].end <= offset) range += 1
    const escaped = [...Array(character.length).keys()]
      .map(index => `\\u${character.charCodeAt(index).toString(16).padStart(4, '0')}`).join('')
    const current = raw[range]
    const inside = current !== undefined && current.start <= offset
    if (inside && !current.stringRaw) {
      throw new Error(`Cannot escape ${escaped} in a tagged template other than String.raw: its tag can read the source text.`)
    }
    // After an odd run of backslashes, the escape (or the substitution) would itself be escaped.
    let backslashes = 0
    while (source[offset - 1 - backslashes] === '\\') backslashes += 1
    if (backslashes % 2 === 1) throw new Error(`Cannot escape ${escaped} after a backslash in the Worker bundle.`)
    // String.raw keeps an escape as written, but inserts a substitution's value.
    return inside ? `\${"${escaped}"}` : escaped
  })
  parseModule(output)
  return output
}

function parseModule(source) {
  return parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
}

/** Text ranges of tagged templates, in source order. */
function rawTemplateRanges(source) {
  const ranges = []
  const pending = [parseModule(source)]
  while (pending.length > 0) {
    const node = pending.pop()
    if (node.type === 'TaggedTemplateExpression') {
      const stringRaw = source.slice(node.tag.start, node.tag.end) === 'String.raw'
      for (const { start, end } of node.quasi.quasis) ranges.push({ start, end, stringRaw })
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (typeof child?.type === 'string') pending.push(child)
      }
    }
  }
  return ranges.sort((left, right) => left.start - right.start)
}

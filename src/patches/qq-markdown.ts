import { lexer, type Token, type Tokens } from 'marked'

function entities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (raw, value: string) => {
    const names: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    if (value[0] !== '#') {
      return names[value.toLowerCase()] ?? raw
    }
    const number =
      value[1].toLowerCase() === 'x' ? parseInt(value.slice(2), 16) : parseInt(value.slice(1), 10)
    return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : raw
  })
}

function tokenFallback(token: Token): string {
  if ('text' in token && token.text !== undefined && token.text !== null) {
    return String(token.text)
  }
  return String(token.raw ?? '')
}

function inline(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      if (token.type === 'codespan') {
        return (token as Tokens.Codespan).text
      }
      if (token.type === 'image') {
        const image = token as Tokens.Image
        return '[图片' + (image.text ? '：' + image.text : '') + ']'
      }
      if (token.type === 'link') {
        const link = token as Tokens.Link
        const label = inline(link.tokens ?? [])
        const href = link.href ?? ''
        return label === href || !href ? label : label + ' (' + href + ')'
      }
      if (token.type === 'br') {
        return '\n'
      }
      if ('tokens' in token && Array.isArray(token.tokens)) {
        return inline(token.tokens)
      }
      return entities(tokenFallback(token))
    })
    .join('')
}

function blocks(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      if (token.type === 'space') {
        return '\n'
      }
      if (token.type === 'code') {
        return (token as Tokens.Code).text + '\n'
      }
      if (token.type === 'blockquote') {
        const quote = token as Tokens.Blockquote
        return blocks(quote.tokens).replace(/^/gm, '> ') + '\n'
      }
      if (token.type === 'list') {
        const list = token as Tokens.List
        return (
          list.items
            .map((item: Tokens.ListItem, index: number) => {
              const prefix = list.ordered ? String(Number(list.start) + index) + '. ' : '• '
              const content = blocks(item.tokens).replace(/\n+$/, '')
              return prefix + content.replace(/\n/g, '\n  ')
            })
            .join('\n') + '\n'
        )
      }
      if (token.type === 'table') {
        const table = token as Tokens.Table
        const row = (cells: readonly Tokens.TableCell[]) =>
          cells.map((cell) => inline(cell.tokens ?? [])).join(' | ')
        return [row(table.header), ...table.rows.map(row)].join('\n') + '\n'
      }
      if (token.type === 'hr') {
        return '——\n'
      }
      if ('tokens' in token && Array.isArray(token.tokens)) {
        return inline(token.tokens) + '\n'
      }
      return entities(tokenFallback(token)) + '\n'
    })
    .join('')
}

/** Flatten Markdown structurally; code and intraword underscores are never treated as emphasis. */
export function qqPlainText(text: string): string {
  return blocks(lexer(text, { gfm: true })).replace(/^\n+|\n+$/g, '')
}

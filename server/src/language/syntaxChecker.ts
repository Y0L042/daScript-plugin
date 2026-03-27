import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver-types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let parser: any = null

// Regex matching lines that can start a new top-level declaration.
// Used to split large ERROR nodes caused by cascading error recovery.
const TOP_LEVEL_DECL = /^(def |class |struct |enum |typedef |require |options |let |var |\[)/

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getParser(): any {
  if (parser) return parser
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Parser = require('tree-sitter')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const DaScript = require('tree-sitter-daslang')
    console.log('[SyntaxChecker] Loaded language binding:', JSON.stringify(Object.keys(DaScript)))
    const p = new Parser()
    p.setLanguage(DaScript)
    const testTree = p.parse('')
    if (!testTree) {
      console.error('[SyntaxChecker] setLanguage succeeded but parse returned null — language binding format may be wrong')
      return null
    }
    parser = p
    console.log('[SyntaxChecker] Tree-sitter parser initialized successfully')
  } catch (e) {
    console.error('[SyntaxChecker] Failed to load tree-sitter parser:', e)
    return null
  }
  return parser
}

/**
 * Parse source with tree-sitter and return diagnostics for ERROR/MISSING nodes.
 * This is fault-tolerant: it parses the entire file regardless of errors and
 * does not resolve `require` statements (purely structural syntax check).
 */
export function checkSyntax(source: string): Diagnostic[] {
  const p = getParser()
  if (!p) return []

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let tree: any
  try {
    tree = p.parse(source)
  } catch (e) {
    console.error('[SyntaxChecker] Parse error:', e)
    return []
  }

  if (!tree) {
    console.error('[SyntaxChecker] parse() returned null')
    return []
  }

  const diagnostics: Diagnostic[] = []
  collectErrors(tree.rootNode, diagnostics, 0)
  return diagnostics
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectErrors(node: any, out: Diagnostic[], rowOffset: number): void {
  if (node.isMissing) {
    const start = node.startPosition
    const end = node.endPosition
    out.push({
      range: {
        start: { line: rowOffset + start.row, character: start.column },
        end: { line: rowOffset + Math.max(end.row, start.row), character: Math.max(end.column, start.column + 1) },
      },
      message: `Syntax error: missing ${node.type}`,
      severity: DiagnosticSeverity.Error,
      source: 'daScript (syntax)',
    })
    return
  }

  if (node.type === 'ERROR') {
    const errRow = rowOffset + node.startPosition.row
    const text: string = node.text ?? ''
    const lines = text.split('\n')

    // When error recovery cascades (e.g. bare identifier at top level swallows
    // subsequent valid declarations), try to split at the next top-level keyword
    // on a non-indented line and re-parse the tail independently.
    let splitLine = -1
    for (let i = 1; i < lines.length; i++) {
      if (TOP_LEVEL_DECL.test(lines[i])) {
        splitLine = i
        break
      }
    }

    if (splitLine > 0) {
      // Report the pre-split error (first non-blank line of the error text)
      const errorLines = lines.slice(0, splitLine)
      const firstNonEmpty = errorLines.findIndex(l => l.trim().length > 0)
      if (firstNonEmpty >= 0) {
        const errText = errorLines[firstNonEmpty].trim().slice(0, 40)
        const errLineInFile = errRow + firstNonEmpty
        const endLineInFile = errRow + splitLine - 1
        out.push({
          range: {
            start: { line: errLineInFile, character: 0 },
            end: { line: endLineInFile, character: lines[splitLine - 1].length },
          },
          message: errText ? `Syntax error: unexpected '${errText}'` : 'Syntax error',
          severity: DiagnosticSeverity.Error,
          source: 'daScript (syntax)',
        })
      }
      // Re-parse the tail (from the top-level keyword onward)
      const tail = lines.slice(splitLine).join('\n')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let subTree: any
      try {
        subTree = parser.parse(tail)
      } catch {
        subTree = null
      }
      if (subTree) {
        collectErrors(subTree.rootNode, out, errRow + splitLine)
      }
      return
    }

    // No split found — report the whole ERROR region
    const start = node.startPosition
    const end = node.endPosition
    const snippet = text.trim().slice(0, 40)
    out.push({
      range: {
        start: { line: errRow, character: start.column },
        end: { line: rowOffset + end.row, character: end.column },
      },
      message: snippet ? `Syntax error: unexpected '${snippet}'` : 'Syntax error',
      severity: DiagnosticSeverity.Error,
      source: 'daScript (syntax)',
    })
    return
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const child of node.children as any[]) {
    collectErrors(child, out, rowOffset)
  }
}

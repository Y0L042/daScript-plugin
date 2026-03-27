import { TextDocument } from 'vscode-languageserver-textdocument'
import {
  CompletionItem,
  CompletionItemKind,
  Diagnostic,
  DiagnosticSeverity,
  DiagnosticTag,
  MarkupContent,
  Range,
} from 'vscode-languageserver-types'
import { URI } from 'vscode-uri'
import * as fs from 'fs'

import {
  ValidationResult,
  FixedValidationResult,
  DasToken,
  CompletionAt,
  DasError,
  ModuleRequirement,
  TokenKind,
  AtToRange,
  AtToUri,
  enumDetail,
  enumDocs,
  enumValueDetail,
  enumValueDocs,
  structDetail,
  structDocs,
  structFieldDetail,
  structFieldDocs,
  typedefDetail,
  typedefDocs,
  typeDeclDetail,
  typeDeclDocs,
  globalDetail,
  globalDocs,
  funcDetail,
  funcDocs,
  funcArgDetail,
  funcArgDocs,
  findTypeDecl,
  findTypeDef,
  findStruct,
  findEnum,
  typeDeclIter,
  typeDeclDefinition,
  describeToken,
  PROPERTY_PREFIX,
  MODULE_SORT,
  isRangeEqual,
  isRangeZeroEmpty,
  isRangeLengthZero,
  rangeLength,
} from '../completion'
import { DasSettings } from '../dasSettings'

/**
 * Diagnostic data carrier for code actions
 */
export enum DiagnosticsActionType {
  UnusedReq = 'unusedReq',
}

export interface DiagnosticsAction {
  type: DiagnosticsActionType
  data?: any
}

/**
 * Manages semantic validation results and completion data.
 * Transforms raw compiler JSON into LSP-compatible FixedValidationResult.
 */
export class ValidationCache {
  private validatingResults = new Map<string, FixedValidationResult>()
  private autoFormatResult = new Map<string, string>()

  /**
   * Store a validation result for a document.
   */
  store(uri: string, result: FixedValidationResult): void {
    this.validatingResults.set(uri, result)
  }

  /**
   * Get a validation result by URI, or undefined if not found.
   */
  get(uri: string): FixedValidationResult | undefined {
    return this.validatingResults.get(uri)
  }

  /**
   * Check if a result exists for a URI.
   */
  has(uri: string): boolean {
    return this.validatingResults.has(uri)
  }

  /**
   * Store an auto-format result (formatted source text).
   */
  storeAutoFormatResult(uri: string, text: string): void {
    this.autoFormatResult.set(uri, text)
  }

  /**
   * Get an auto-format result.
   */
  getAutoFormatResult(uri: string): string | undefined {
    return this.autoFormatResult.get(uri)
  }

  /**
   * Clear all cached results.
   */
  clear(): void {
    this.validatingResults.clear()
    this.autoFormatResult.clear()
  }

  /**
   * Get all cached validation results.
   */
  all(): FixedValidationResult[] {
    return Array.from(this.validatingResults.values())
  }
}

/**
 * Add a completion item to the map, deduplicating by label and merging documentation.
 */
function addCompletionItem(map: Array<Map<string, CompletionItem>>, item: CompletionItem) {
  while (map.length <= item.kind) map.push(new Map())
  const items = map[item.kind]
  const it = items.get(item.label)

  if (it != null) {
    if (item.documentation) {
      let wasDoc = it.documentation
      let newDoc = item.documentation

      if (typeof wasDoc != 'string') {
        wasDoc = wasDoc.value
      }
      if (typeof newDoc != 'string') {
        newDoc = newDoc.value
      }

      if (wasDoc != newDoc) {
        if (typeof item.documentation != 'string') {
          const prefixLen = '```dascript\n'.length
          newDoc = newDoc.substring(prefixLen, newDoc.length - 3)
        }

        if (typeof it.documentation == 'string') {
          it.documentation += '\n\n' + newDoc
        } else {
          const mk = it.documentation as MarkupContent
          mk.value = mk.value.substring(0, mk.value.length - 3) + '\n\n' + newDoc + '\n```'
        }
      }
    }

    if (item.insertText) it.insertText = item.insertText
    return
  }

  items.set(item.label, item)
}

/**
 * Map base type to completion item kind.
 */
function baseTypeToCompletionItemKind(baseType: string) {
  if (baseType === 'block' || baseType === 'lambda' || baseType === 'function')
    return CompletionItemKind.Function

  return CompletionItemKind.Struct
}

/**
 * Process compiler validation result and normalize into FixedValidationResult.
 * This function:
 * - Applies range/URI fixups to all locations
 * - Builds completion items from semantic model
 * - Synthesizes property fields
 * - Tracks used/unused modules
 * - Preserves stale results on error
 */
export function storeValidationResult(
  cache: ValidationCache,
  settings: DasSettings,
  doc: TextDocument,
  res: ValidationResult,
  workspaceFolders: string[],
  globalCompletionFile: TextDocument,
  diagnostics: Map<string, Diagnostic[]> = new Map()
): FixedValidationResult {
  const uri = doc.uri
  const fileVersion = doc.version
  const filePath = URI.parse(doc.uri).fsPath

  const fixedResults: FixedValidationResult = {
    ...res,
    uri: uri,
    completionItems: [],
    fileVersion: fileVersion,
    filesCache: new Map(),
    diagnostics,
  }

  // Error resilience: preserve previous completion data if new validation has errors
  if (res.errors.length > 0 && cache.has(uri)) {
    const prev = cache.get(uri)!
    fixedResults.completion = prev.completion
    fixedResults.completionItems = prev.completionItems
    fixedResults.tokens = prev.tokens
  } else {
    // Process semantic model
    const globalCompletionRes = uri != globalCompletionFile.uri ? cache.get(globalCompletionFile.uri) : null
    const globalCompletion = globalCompletionRes ? globalCompletionRes.completion : null
    const isGlobalCompletion = uri == globalCompletionFile.uri

    const modules = new Set<string>()
    const usedModules: Set<string> = new Set()

    function addUsedModule(mod: string) {
      if (mod?.length > 0) usedModules.add(mod)
    }

    const completionMap = new Array<Map<string, CompletionItem>>()

    // Process builtin modules
    for (const name of fixedResults.builtinMods) {
      modules.add(name)
      if (isGlobalCompletion)
        addCompletionItem(completionMap, {
          label: name,
          kind: CompletionItemKind.Module,
          detail: `module ${name}`,
          documentation: `(builtin module)`,
          sortText: MODULE_SORT,
        })
    }

    function addMod(name: string, at: CompletionAt) {
      if (name === undefined || name.length == 0) return
      if (!modules.has(name)) {
        modules.add(name)
        addCompletionItem(completionMap, {
          label: name,
          kind: CompletionItemKind.Module,
          detail: `module ${name}`,
          documentation: `module ${name}\n${at.file}`,
          sortText: MODULE_SORT,
        })
      }
      if (at._uri == uri) addUsedModule(name)
    }

    // Process enums
    for (const e of res.completion.enums) {
      e._range = AtToRange(e)
      e._uri = AtToUri(e, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)

      addCompletionItem(completionMap, {
        label: e.name,
        kind: CompletionItemKind.Enum,
        detail: enumDetail(e),
        documentation: enumDocs(e),
        sortText: MODULE_SORT,
      })

      addMod(e.mod, e)

      for (const ev of e.values) {
        ev._range = AtToRange(ev)
        ev._uri = AtToUri(ev, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)

        addCompletionItem(completionMap, {
          label: ev.name,
          kind: CompletionItemKind.EnumMember,
          detail: enumValueDetail(ev),
          documentation: enumValueDocs(ev, e),
          sortText: MODULE_SORT,
        })
      }

      // Add enum as token
      res.tokens.push({
        ...e,
        declAt: {
          file: '',
          line: 0,
          column: 0,
          lineEnd: 0,
          columnEnd: 0,
          _range: undefined,
          _uri: '',
          _originalText: '',
        },
        kind: TokenKind.Enum,
        alias: '',
        value: '',
        parentTdk: '',
        isUnused: false,
        isConst: true,
      })
    }

    // Process structs
    for (const s of res.completion.structs) {
      if (s.column !== undefined) s.column++ // magic number to fix column
      if (s.parentName === undefined) s.parentName = ''
      if (s.parentMod === undefined) s.parentMod = ''
      if (s.mod === undefined) s.mod = ''
      if (s.fields === undefined) s.fields = []
      if (s.isClass === undefined) s.isClass = false
      if (s.isLambda === undefined) s.isLambda = false
      if (s.isGenerator === undefined) s.isGenerator = false
      if (s.gen === undefined) s.gen = false

      for (const f of s.fields) {
        if (f.isPrivate === undefined) f.isPrivate = false
        if (f.gen === undefined) f.gen = false
      }

      s._range = AtToRange(s)
      s._uri = AtToUri(s, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)

      addCompletionItem(completionMap, {
        label: s.name,
        kind: s.isClass ? CompletionItemKind.Class : CompletionItemKind.Struct,
        detail: structDetail(s),
        documentation: structDocs(s),
        sortText: MODULE_SORT,
      })

      addMod(s.mod, s)
      if (s._uri == uri && s.parentMod.length > 0) addMod(s.parentMod, s)

      for (const sf of s.fields) {
        sf._range = AtToRange(sf)
        sf._uri = AtToUri(sf, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)

        addCompletionItem(completionMap, {
          label: sf.name,
          kind: CompletionItemKind.Field,
          detail: structFieldDetail(sf),
          documentation: structFieldDocs(sf, s),
          sortText: MODULE_SORT,
        })
      }
    }

    // Process type declarations
    for (const t of res.completion.typeDecls) {
      if (t.fields === undefined) t.fields = []
      if (t.dim === undefined) t.dim = []
      if (t.alias === undefined) t.alias = ''
      if (t.enumName === undefined) t.enumName = ''
      if (t.structName === undefined) t.structName = ''
      if (t.mod === undefined) t.mod = ''
      if (t.tdk1 === undefined) t.tdk1 = ''
      if (t.tdk2 === undefined) t.tdk2 = ''
      if (t.canCopy === undefined) t.canCopy = false
      if (t.canMove === undefined) t.canMove = false
      if (t.canClone === undefined) t.canClone = false

      t._range = AtToRange(t)
      t._uri = AtToUri(t, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)

      if (t._uri == uri) addUsedModule(t.mod)
    }

    // Process type definitions
    for (const t of res.completion.typeDefs) {
      t._range = AtToRange(t)
      t._uri = AtToUri(t, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)

      const valueType = findTypeDecl(t.tdk, res.completion, globalCompletion)

      addCompletionItem(completionMap, {
        label: t.name,
        kind: valueType != null ? baseTypeToCompletionItemKind(valueType.baseType) : CompletionItemKind.Struct,
        detail: typedefDetail(t),
        documentation: typedefDocs(t),
        sortText: MODULE_SORT,
      })

      addMod(t.mod, t)
    }

    // Process globals
    for (const g of res.completion.globals) {
      g._range = AtToRange(g)
      g._uri = AtToUri(g, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)

      addCompletionItem(completionMap, {
        label: g.name,
        kind: CompletionItemKind.Variable,
        detail: globalDetail(g),
        documentation: globalDocs(g),
        sortText: MODULE_SORT,
      })

      addMod(g.mod, g)
    }

    // Prepare functions
    for (const f of res.completion.functions) {
      if (f.mod === undefined) f.mod = ''
      if (f.origMod === undefined) f.origMod = ''
      if (f.cpp === undefined) f.cpp = ''
      if (f.args === undefined) f.args = []
      if (f.gen === undefined) f.gen = false
      if (f.isClassMethod === undefined) f.isClassMethod = false
      if (f.isGeneric === undefined) f.isGeneric = false

      for (const arg of f.args) {
        if (arg.alias === undefined) arg.alias = ''
        if (arg.variable === undefined) arg.variable = false
        if (arg.value === undefined) arg.value = ''
      }
    }

    // Process functions with property synthesis
    for (const f of res.completion.functions) {
      f._range = AtToRange(f)
      f._uri = AtToUri(f, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)
      f.decl._range = AtToRange(f.decl)
      f.decl._uri = AtToUri(f.decl, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)

      // Synthesize property fields from operator functions
      if ((f.args.length == 1 || f.args.length == 2) && f.name.startsWith(PROPERTY_PREFIX)) {
        for (const argTdk of f.args[0].tdk) {
          const td = findTypeDecl(argTdk, res.completion, globalCompletion)
          if (td) {
            typeDeclIter(td, res.completion, globalCompletion, (td, st, en) => {
              if (st) {
                let name = f.name.substring(2)
                let writeProp = false

                if (name.endsWith('`clone')) {
                  name = name.substring(0, name.length - 6)
                  writeProp = true
                }

                const prop = st.fields.find(f => f.name === name && f._property)
                if (prop) {
                  if (writeProp) prop._writeFn = f
                  else prop._readFn = f
                } else {
                  st.fields.push({
                    name: name,
                    tdk: f.tdk,
                    offset: -1,
                    isPrivate: false,
                    _range: f._range,
                    _uri: f._uri,
                    gen: f.gen,
                    file: f.file,
                    line: f.line || 0,
                    lineEnd: f.lineEnd || 0,
                    column: f.column || 0,
                    columnEnd: f.columnEnd || 0,
                    _originalText: f._originalText,
                    _property: true,
                    _readFn: !writeProp ? f : null,
                    _writeFn: writeProp ? f : null,
                  })
                }
              }
            })
          }
        }
      }

      addMod(f.mod, f)
      if (f._uri == uri) addUsedModule(f.origMod)

      // Add function arguments to completion
      for (const arg of f.args) {
        arg._range = AtToRange(arg)
        arg._uri = AtToUri(arg, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)

        addCompletionItem(completionMap, {
          label: arg.name,
          kind: CompletionItemKind.Variable,
          detail: funcArgDetail(arg),
          documentation: funcArgDocs(arg),
          sortText: MODULE_SORT,
        })

        if (arg.alias.length > 0) {
          addCompletionItem(completionMap, {
            label: arg.alias,
            kind: CompletionItemKind.Variable,
            detail: funcArgDetail(arg),
            documentation: funcArgDocs(arg),
            sortText: MODULE_SORT,
          })
        }
      }
    }

    // Filter and process tokens
    const tokens = fixedResults.tokens
    fixedResults.tokens = []

    let tokenIdx = -1
    let prevToken: DasToken = null

    for (const token of tokens) {
      tokenIdx++

      // Normalize token fields
      if (token.mod === undefined) token.mod = ''
      if (token.name === undefined) token.name = ''
      if (token.value === undefined) token.value = ''
      if (token.alias === undefined) token.alias = ''
      if (token.parentTdk === undefined) token.parentTdk = ''
      if (token.isUnused === undefined) token.isUnused = false
      if (token.isConst === undefined) token.isConst = false

      token._uri = AtToUri(token, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)

      // Filter to current file only
      if (token._uri != uri) continue

      addUsedModule(token.mod)
      token._range = AtToRange(token)
      token._originalText = doc.getText(token._range)

      // Range/text fixups for specific token kinds
      if (token.kind == TokenKind.Struct) {
        token._range.start.character++
        token._originalText = doc.getText(token._range)
      } else if (token.kind == TokenKind.ExprField) {
        if (token._originalText == '->') {
          token._range.start.character += 2
          token._range.end.character += token.name.length
          token._originalText = doc.getText(token._range)
        } else if (token.name == 'self' && rangeLength(token._range) < token.name.length) {
          token.declAt.line = -1
        }
      } else if (token.kind == TokenKind.Typedecl) {
        if (prevToken && isRangeEqual(prevToken._range, token._range)) {
          token._range.start.character = token._range.end.character
          token._originalText = ''
          token.declAt.line = -1
        }
      }

      // Process declaration locations
      if (token.declAt.line !== undefined && token.declAt.line >= 0) {
        token.declAt._range = AtToRange(token.declAt)
        token.declAt._uri = AtToUri(token.declAt, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)
      } else {
        token.declAt._range = Range.create(0, 0, 0, 0)
        token.declAt._uri = ''
      }

      fixedResults.tokens.push(token)

      // Add local variables to completion
      if (token.kind == TokenKind.ExprLet) {
        addCompletionItem(completionMap, {
          label: token.name,
          kind: CompletionItemKind.Variable,
          detail: token.name,
          documentation: describeToken(token, res.completion, globalCompletion),
          sortText: MODULE_SORT,
        })
      }

      // Resolve declaration locations for special tokens
      if (isRangeZeroEmpty(token.declAt._range)) {
        if (token.kind == TokenKind.Typedecl) {
          if (!isRangeLengthZero(token._range)) {
            const td = findTypeDecl(token.tdk, res.completion, globalCompletion)
            if (td != null) {
              addUsedModule(td.mod)
              const td2 = typeDeclDefinition(td, res.completion, globalCompletion)
              if (td2 != null) {
                token.declAt = td2
              }
            }
            if (isRangeZeroEmpty(token.declAt._range) && token.alias.length > 0) {
              const td = findTypeDef(token.alias, token.mod, res.completion, globalCompletion)
              if (td != null) {
                addUsedModule(td.mod)
                token.declAt = td
              }
            }
          }
        } else if (token.kind == TokenKind.Struct || token.kind == TokenKind.Handle) {
          const st = findStruct(token.name, token.mod, res.completion, globalCompletion)
          if (st) {
            addUsedModule(st.mod)
            token.declAt = st
          }
        } else if (token.kind == TokenKind.ExprConstEnumeration) {
          const td = findTypeDecl(token.tdk, res.completion, globalCompletion)
          if (td && td.enumName.length > 0) {
            const en = findEnum(td.enumName, td.mod, res.completion, globalCompletion)
            if (en) {
              addUsedModule(en.mod)
              for (const ev of en.values) {
                const reqName = `${en.name} ${ev.name}`
                if (token.name == reqName) {
                  token.declAt = ev
                  break
                }
              }
              if (isRangeZeroEmpty(token.declAt._range)) token.declAt = en
            }
          }
        } else if (token.kind == TokenKind.ExprMakeStruct) {
          const td = findTypeDecl(token.tdk, res.completion, globalCompletion)
          if (td) {
            const st = findStruct(td.structName, td.mod, res.completion, globalCompletion)
            if (st) {
              addUsedModule(st.mod)
              token.declAt = st
            }
          }
        } else if (token.kind == TokenKind.ExprConstBitfield) {
          if (token.alias.length > 0) {
            const td = findTypeDef(token.alias, token.mod, res.completion, globalCompletion)
            if (td != null) {
              addUsedModule(td.mod)
              token.declAt = td
            }
          }
        }
      }

      // Resolve parent type declarations
      if (isRangeZeroEmpty(token.declAt._range) && token.parentTdk.length > 0) {
        const parentTypeDecl = findTypeDecl(token.parentTdk, res.completion, globalCompletion)
        if (parentTypeDecl) {
          typeDeclIter(parentTypeDecl, res.completion, globalCompletion, (td, st, en, tf) => {
            if (st) {
              addUsedModule(st.mod)
              const field = st.fields.find(f => f.name === token.name)
              if (field) {
                token.declAt = field._property ? (field._writeFn.decl ?? field._readFn.decl) : field
              }
            }
            if (en) {
              addUsedModule(en.mod)
              const value = en.values.find(v => v.name === token.name)
              if (value) {
                token.declAt = value
              }
            }
          })
        }
        if (isRangeZeroEmpty(token.declAt._range))
          token.declAt = typeDeclDefinition(parentTypeDecl, res.completion, globalCompletion)
      }

      // Resolve goto/label references
      for (const token of fixedResults.tokens) {
        if (token._uri != uri) continue
        if (!isRangeZeroEmpty(token.declAt._range)) continue

        if (token.kind == TokenKind.ExprGoto) {
          const label = token.name
          if (label.length > 0) {
            let found = false
            let prevIdx = tokenIdx - 1

            while (prevIdx >= 0) {
              const prevToken = tokens[prevIdx]
              if (prevToken.kind == TokenKind.ExprLabel && prevToken.name == label && prevToken._uri == uri) {
                token.declAt = prevToken
                found = true
                break
              }
              if (prevToken.kind == TokenKind.Func) break
              prevIdx--
            }

            if (!found) {
              let nextIdx = tokenIdx + 1
              while (nextIdx < tokens.length) {
                const nextToken = tokens[nextIdx]
                if (nextToken.kind == TokenKind.ExprLabel && nextToken.name == label && nextToken._uri == uri) {
                  token.declAt = nextToken
                  found = true
                  break
                }
                if (nextToken.kind == TokenKind.Func) break
                nextIdx++
              }
            }
          }
        }
      }

      // Track module usages from function calls
      if (token.kind == TokenKind.ExprCall || token.kind == TokenKind.ExprAddr) {
        for (const fn of fixedResults.completion.functions) {
          if (fn.name === token.name && fn.mod === token.mod) {
            addUsedModule(fn.mod)
            addUsedModule(fn.origMod)
          }
        }
        if (globalCompletion) {
          for (const fn of globalCompletion.functions) {
            if (fn.name === token.name && fn.mod === token.mod) {
              addUsedModule(fn.mod)
              addUsedModule(fn.origMod)
            }
          }
        }
      }

      // Fallback to type descriptor
      if (token.kind != TokenKind.Func && token.kind != TokenKind.ExprDebug && token.kind != TokenKind.ExprAddr && token.tdk.length > 0) {
        const td = findTypeDecl(token.tdk, res.completion, globalCompletion)
        if (td) {
          addUsedModule(td.mod)
        }
      }

      // Add block args and assumptions to completion
      if (token.kind == TokenKind.BlockArg) {
        addCompletionItem(completionMap, {
          label: token.name,
          kind: CompletionItemKind.Variable,
          detail: token.name,
          documentation: describeToken(token, res.completion, globalCompletion),
          sortText: MODULE_SORT,
        })
      } else if (token.kind == TokenKind.ExprAssume) {
        token.declAt = token
        addCompletionItem(completionMap, {
          label: token.name,
          kind: CompletionItemKind.Variable,
          detail: token.name,
          documentation: describeToken(token, res.completion, globalCompletion),
          sortText: MODULE_SORT,
        })
      }

      prevToken = token
    }

    // Add generic function tokens
    for (const f of fixedResults.completion.functions) {
      addCompletionItem(completionMap, {
        label: f.name,
        kind: CompletionItemKind.Function,
        detail: funcDetail(f),
        documentation: funcDocs(f),
        sortText: MODULE_SORT,
      })

      if (f.isGeneric) {
        fixedResults.tokens.push({
          kind: TokenKind.Func,
          name: f.name,
          mod: f.mod,
          _range: f._range,
          _uri: f._uri,
          _originalText: doc.getText(f._range),
          declAt: f.decl,
          value: funcDetail(f),
          alias: '',
          tdk: f.tdk,
          parentTdk: '',
          isUnused: false,
          isConst: false,
          file: f.file,
          line: f.line || 0,
          column: f.column || 0,
          lineEnd: f.lineEnd || 0,
          columnEnd: f.columnEnd || 0,
        })
      }
    }

    // Track module requirement usages
    const allReq = new Map<string, { origin: ModuleRequirement; depth: number }>()

    for (const mod of fixedResults.requirements) {
      mod._uri = uri
      mod._range = AtToRange(mod)

      if (mod.req.length > 0) {
        mod._range.start.character -= 'require '.length
      }

      let fileName = AtToUri(mod, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)
      if (!fs.existsSync(URI.parse(fileName).fsPath)) {
        fileName = ''
      }

      const declAt: CompletionAt = {
        _range: Range.create(0, 0, 0, fileName.length > 0 ? 1 : 0),
        _uri: fileName,
        file: '',
        line: 0,
        column: 0,
        lineEnd: 0,
        columnEnd: 0,
        _originalText: '',
      }

      fixedResults.tokens.unshift({
        kind: TokenKind.Require,
        name: mod.req,
        mod: mod.mod,
        _range: mod._range,
        _uri: mod._uri,
        _originalText: doc.getText(mod._range),
        declAt: declAt,
        alias: '',
        value: '',
        tdk: '',
        parentTdk: '',
        isUnused: false,
        isConst: false,
        file: mod.file,
        line: mod.line || 0,
        column: mod.column || 0,
        lineEnd: mod.lineEnd || 0,
        columnEnd: mod.columnEnd || 0,
      })

      allReq.set(mod.mod, { origin: mod, depth: 0 })

      for (const req of mod.dependencies) {
        const sub = allReq.get(req.mod)
        if (sub != null) {
          if (req.depth < sub.depth) {
            sub.depth = req.depth
            sub.origin = mod
          }
        } else {
          allReq.set(req.mod, { origin: mod, depth: req.depth })
        }
      }
    }

    // Mark used modules
    for (const req of usedModules.keys()) {
      const mod = allReq.get(req)
      if (mod != null) {
        mod.origin._used = true
      }
    }

    // Add unused requirement diagnostics
    for (const req of fixedResults.requirements) {
      if (!req._used && !req.isPublic) {
        if (!diagnostics.has(uri)) diagnostics.set(uri, [])

        const data: DiagnosticsAction = {
          type: DiagnosticsActionType.UnusedReq,
          data: req.req,
        }

        diagnostics.get(uri).push({
          range: req._range,
          message: `unused module ${req.req}`,
          severity: DiagnosticSeverity.Hint,
          tags: [DiagnosticTag.Unnecessary],
          data: data,
        })
      }
    }

    // Add global completion items (keywords, types, meta-calls, options)
    if (uri == globalCompletionFile.uri) {
      const keywords = [
        'capture',
        'struct',
        'class',
        'let',
        'def',
        'while',
        'if',
        'static_if',
        'else',
        'for',
        'recover',
        'true',
        'false',
        'new',
        'typeinfo',
        'type',
        'in',
        'is',
        'as',
        'elif',
        'static_elif',
        'array',
        'return',
        'null',
        'break',
        'try',
        'options',
        'table',
        'expect',
        'const',
        'require',
        'operator',
        'enum',
        'finally',
        'delete',
        'deref',
        'typedef',
        'typedecl',
        'with',
        'aka',
        'assume',
        'cast',
        'override',
        'abstract',
        'upcast',
        'iterator',
        'var',
        'addr',
        'continue',
        'where',
        'pass',
        'reinterpret',
        'module',
        'public',
        'label',
        'goto',
        'implicit',
        'explicit',
        'shared',
        'private',
        'smart_ptr',
        'unsafe',
        'inscope',
        'static',
        'fixed_array',
        'default',
        'uninitialized',
      ]

      for (const kw of keywords) {
        addCompletionItem(completionMap, {
          label: kw,
          kind: CompletionItemKind.Keyword,
          documentation: `keyword ${kw}`,
          sortText: MODULE_SORT,
        })
      }

      const basicTypes = [
        'bool',
        'void',
        'string',
        'auto',
        'int',
        'int2',
        'int3',
        'int4',
        'uint',
        'bitfield',
        'uint2',
        'uint3',
        'uint4',
        'float',
        'float2',
        'float3',
        'float4',
        'range',
        'urange',
        'range64',
        'urange64',
        'block',
        'int64',
        'uint64',
        'double',
        'function',
        'lambda',
        'int8',
        'uint8',
        'int16',
        'uint16',
        'tuple',
        'variant',
        'generator',
        'yield',
        'sealed',
        'template',
      ]

      for (const bt of basicTypes) {
        addCompletionItem(completionMap, {
          label: bt,
          kind: CompletionItemKind.Class,
          documentation: `type ${bt}`,
          sortText: MODULE_SORT,
        })
      }

      const metaCalls: Map<string, string[]> = new Map()
      metaCalls.set('assert', ['def assert(cond)', 'def assert(cond, string)'])
      metaCalls.set('verify', ['def verify(cond)', 'def verify(cond, string)'])
      metaCalls.set('static_assert', ['def static_assert(cond)', 'def static_assert(cond, string)'])
      metaCalls.set('concept_assert', ['def concept_assert(cond)', 'def concept_assert(cond, string)'])
      metaCalls.set('debug', ['def debug(value : auto(T)) : T', 'def debug(value : auto(T), string) : T'])
      metaCalls.set('memzero', ['def memzero(ref)'])

      for (const [name, descriptions] of metaCalls.entries()) {
        for (const desc of descriptions) {
          addCompletionItem(completionMap, {
            label: name,
            kind: CompletionItemKind.Function,
            documentation: desc,
            sortText: MODULE_SORT,
          })
        }
      }

      const options = [
        'lint',
        'only_fast_aot',
        'aot_order_side_effects',
        'no_global_heap',
        'no_global_variables',
        'no_global_variables_at_all',
        'no_unused_function_arguments',
        'no_unused_block_arguments',
        'no_deprecated',
        'no_aliasing',
        'strict_smart_pointers',
        'no_init',
        'no_local_class_members',
        'report_invisible_functions',
        'report_private_functions',
        'stack',
        'intern_strings',
        'multiple_contexts',
        'persistent_heap',
        'heap_size_hint',
        'heap_size_limit',
        'string_heap_size_hint',
        'string_heap_size_limit',
        'gc',
        'solid_context',
        'no_aot',
        'aot_prologue',
        'log',
        'log_optimization_passes',
        'log_optimization',
        'log_stack',
        'log_init',
        'log_symbol_use',
        'log_var_scope',
        'log_nodes',
        'log_nodes_aot_hash',
        'log_mem',
        'log_debug_mem',
        'log_cpp',
        'log_aot',
        'log_infer_passes',
        'log_require',
        'log_compile_time',
        'log_total_compile_time',
        'log_generics',
        'log_mn_hash',
        'log_gmn_hash',
        'log_ad_hash',
        'log_aliasing',
        'print_ref',
        'print_var_access',
        'print_c_style',
        'print_func_use',
        'rtti',
        'optimize',
        'fusion',
        'remove_unused_symbols',
        'always_export_initializer',
        'infer_time_folding',
        'disable_run',
        'max_infer_passes',
        'indenting',
        'debugger',
        'profiler',
        'skip_lock_checks',
        'skip_module_lock_checks',
        'threadlock_context',
      ]

      for (const opt of options) {
        addCompletionItem(completionMap, {
          label: `options ${opt}`,
          kind: CompletionItemKind.Keyword,
          documentation: `options ${opt}`,
          sortText: MODULE_SORT,
        })
      }
    }

    // Merge with global completion
    if (globalCompletionRes) {
      for (const it of globalCompletionRes.completionItems) {
        addCompletionItem(completionMap, it)
      }
    }

    // Flatten completion items from map into array
    for (const [_, items] of completionMap.entries()) {
      fixedResults.completionItems.push(...items.values())
    }

    // Format documentation as markdown
    for (const item of fixedResults.completionItems) {
      if (typeof item.documentation === 'string') {
        item.documentation = {
          kind: 'markdown',
          value: '```dascript\n' + item.documentation + '\n```',
        }
      }
    }
  }

  // Convert compiler errors/warnings to diagnostics
  console.log(`[Validation] ${res.errors.length} error(s) from compiler for ${uri}`)
  for (const error of res.errors) {
    error._range = AtToRange(error)
    error._uri = AtToUri(error, filePath, settings, workspaceFolders, res.dasRoot, fixedResults.filesCache)
    console.log(`[Validation]   error: file=${JSON.stringify(error.file)} uri=${error._uri} line=${error.line} what=${JSON.stringify(error.what)}`)
    if (!error._uri) continue
    if (!diagnostics.has(error._uri)) diagnostics.set(error._uri, [])
    const msg = error.what.trim() + (error.extra?.trim() ? '\n' + error.extra.trim() : '')
    diagnostics.get(error._uri)!.push({
      range: error._range,
      message: msg,
      code: error.cerr,
      severity: error.level === 0 ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
      source: 'daScript',
    })
  }

  return fixedResults
}

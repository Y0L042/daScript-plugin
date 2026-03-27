/**
 * daScript LSP Server - MVP-1
 *
 * Minimal entry point that wires core transport modules.
 * This version handles only basic LSP protocol (initialize, shutdown, text document sync).
 * Language features will be added incrementally in later MVPs.
 *
 * Supports both stdio and TCP transport:
 *   node server.js --stdio
 *   node server.js --listen 5000
 *   node server.js --stdio --listen 5000
 */

import * as net from 'net'
import { MessageReader } from './core/rpc'
import { MessageWriter } from './core/rpc'
import { LSPServer } from './core/lspServer'
import { TextDocuments } from './core/textDocuments'
import { CompilerService } from './language/compiler'
import { ValidationCache, storeValidationResult } from './language/validation'
import { checkSyntax } from './language/syntaxChecker'
import { ValidationQueue } from './validatingQueue'
import { DasSettings, defaultSettings } from './dasSettings'
import { TextDocument } from 'vscode-languageserver-textdocument'

/**
 * Parse command-line arguments
 */
const args = process.argv.slice(2)
let useStdio = args.includes('--stdio')
let listenPort: number | null = null

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--listen' && i + 1 < args.length) {
    listenPort = parseInt(args[i + 1], 10)
  }
}

// Default to stdio if no --listen specified
if (!listenPort) {
  useStdio = true
}

/**
 * Create and wire LSP server for a given transport (stdio or socket)
 */
function createAndWireServer(reader: MessageReader, writer: MessageWriter) {
  const server = new LSPServer({ reader, writer })
  const docs = new TextDocuments()
  const compiler = new CompilerService()
  const validation = new ValidationCache()
  const queue = new ValidationQueue(4)

  // Settings resolved after initialize
  let settings: DasSettings = defaultSettings
  let workspaceFolders: string[] = []
  let validationEnabled = true

  // Once client sends initialized, apply settings and workspace folders
  server.onNotification('initialized', async () => {
    const opts = server.getInitializationOptions()
    if (opts) {
      settings = { ...defaultSettings, ...opts }
      console.log(`[Server] Settings applied: compiler=${settings.compiler}`)
    }
    workspaceFolders = server.getWorkspaceFolders()
    if (workspaceFolders.length > 0) {
      console.log(`[Server] Workspace folders: ${workspaceFolders.join(', ')}`)
    }
  })

  // Placeholder document used as globalCompletionFile sentinel
  const globalCompletionPlaceholder = TextDocument.create('das://global-completion', 'dascript', 0, '')

  // Debounce timers — one per URI. Prevents flooding the compiler with every keystroke.
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function scheduleValidation(uri: string, delayMs = 300) {
    const existing = debounceTimers.get(uri)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      debounceTimers.delete(uri)
      runValidationAndPublish(uri).catch(err => {
        console.error(`[Server] Scheduled validation error for ${uri}: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, delayMs)
    debounceTimers.set(uri, timer)
  }

  docs.setOnDidOpen(async (params) => {
    scheduleValidation(params.textDocument.uri, 0)
  })

  docs.setOnDidChange(async (params) => {
    scheduleValidation(params.textDocument.uri)
  })

  docs.setOnDidSave(async (params) => {
    scheduleValidation(params.textDocument.uri, 0)
  })

  async function runValidationAndPublish(uri: string) {
    const doc = docs.get(uri)
    if (!doc || !validationEnabled) return

    const versionAtStart = doc.version

    try {
      await queue.enqueue(uri, versionAtStart, async (registerProcess) => {
        const docAtRun = docs.get(uri)
        if (!docAtRun || docAtRun.version !== versionAtStart) return

        const { result } = await compiler.runValidation(
          docAtRun, settings, workspaceFolders, false, false, registerProcess
        )

        // Stale-result guard: if the document changed while compiling and there are errors,
        // discard — the error positions belong to the old version.
        // If the result is clean (no errors), apply it anyway: a brief false "all clear"
        // is far less harmful than a stale squiggle that never clears.
        const currentDoc = docs.get(uri)
        if (!currentDoc) return
        if (currentDoc.version !== versionAtStart && result.errors.length > 0) {
          console.log(`[Server] Discarding stale validation with errors for ${uri} (v${versionAtStart} → v${currentDoc.version})`)
          return
        }

        const prev = validation.get(uri)
        const fixed = storeValidationResult(validation, settings, docAtRun, result, workspaceFolders, globalCompletionPlaceholder)
        validation.store(uri, fixed)

        // Run tree-sitter syntax check and merge into diagnostics for this URI.
        // Syntax check is fault-tolerant: it parses the whole file regardless of missing requires.
        // Only add syntax errors for lines not already covered by compiler errors (to avoid duplicates).
        const syntaxDiags = checkSyntax(docAtRun.getText())
        if (syntaxDiags.length > 0) {
          const compilerLines = new Set<number>()
          for (const [, diags] of fixed.diagnostics) {
            for (const d of diags) compilerLines.add(d.range.start.line)
          }
          const newSyntax = syntaxDiags.filter(d => !compilerLines.has(d.range.start.line))
          if (newSyntax.length > 0) {
            const existing = fixed.diagnostics.get(uri) ?? []
            fixed.diagnostics.set(uri, [...existing, ...newSyntax])
          }
        }

        // Clear any URIs that the previous validation reported on but this one does not.
        // This ensures stale diagnostics in included files (or old temp-file URIs) are removed.
        if (prev) {
          prev.diagnostics.forEach((_, diagUri) => {
            if (!fixed.diagnostics.has(diagUri)) {
              server.sendNotification('textDocument/publishDiagnostics', { uri: diagUri, diagnostics: [] })
            }
          })
        }

        fixed.diagnostics.forEach((diags, diagUri) => {
          server.sendNotification('textDocument/publishDiagnostics', { uri: diagUri, diagnostics: diags })
        })
        if (!fixed.diagnostics.has(uri)) {
          server.sendNotification('textDocument/publishDiagnostics', { uri, diagnostics: [] })
        }
        console.log(`[Server] Published diagnostics for ${uri}: ${fixed.diagnostics.get(uri)?.length ?? 0} issues`)
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg !== 'Process was killed') {
        console.error(`[Server] Validation error for ${uri}: ${msg}`)
      }
    }
  }

  docs.setOnDidClose(async (params) => {
    // Clear diagnostics when file is closed
    server.sendNotification('textDocument/publishDiagnostics', {
      uri: params.textDocument.uri,
      diagnostics: [],
    })
  })

  /**
   * Wire text document notifications to LSP server
   */
  server.onNotification('textDocument/didOpen', async (params) => {
    await docs.handleDidOpen(params)
  })

  server.onNotification('textDocument/didChange', async (params) => {
    await docs.handleDidChange(params)
  })

  server.onNotification('textDocument/didClose', async (params) => {
    await docs.handleDidClose(params)
  })

  server.onNotification('textDocument/didSave', async (params) => {
    await docs.handleDidSave(params)
  })

  return { server, docs }
}

/**
 * Run stdio server
 */
async function runStdioServer() {
  const reader = new MessageReader(process.stdin)
  const writer = new MessageWriter(process.stdout)
  const { server } = createAndWireServer(reader, writer)

  try {
    console.log('[Server] Starting daScript LSP Server (stdio)')
    console.log('[Server] Listening on stdin/stdout')
    await server.run()
    console.log('[Server] Shutdown complete')
  } catch (err) {
    console.error('[Server] Fatal error:', err)
    process.exit(1)
  }
}

/**
 * Run TCP server
 */
async function runTcpServer(port: number) {
  const tcpServer = net.createServer((socket) => {
    console.log(`[Server] Client connected from ${socket.remoteAddress}:${socket.remotePort}`)

    const reader = new MessageReader(socket)
    const writer = new MessageWriter(socket)
    const { server } = createAndWireServer(reader, writer)

    socket.on('error', (err) => {
      console.error(`[Server] Socket error: ${err.message}`)
    })

    socket.on('end', () => {
      console.log(`[Server] Client disconnected from ${socket.remoteAddress}:${socket.remotePort}`)
    })

    // Run the server for this connection
    server.run().catch((err) => {
      console.error('[Server] Error running server for connection:', err)
    })
  })

  tcpServer.listen(port, 'localhost', () => {
    console.log(`[Server] TCP server listening on localhost:${port}`)
  })

  tcpServer.on('error', (err) => {
    console.error(`[Server] TCP server error: ${err.message}`)
    process.exit(1)
  })
}

/**
 * Main entry point
 */
async function main() {
  console.log('[Server] Starting daScript LSP Server (MVP-2)')

  if (useStdio && listenPort) {
    // Both stdio and TCP
    console.log('[Server] Running in dual-mode (stdio + TCP)')
    await runTcpServer(listenPort)
    // Note: stdio runs on main thread, TCP runs on server
    await runStdioServer()
  } else if (listenPort) {
    // TCP only
    await runTcpServer(listenPort)
    // Keep process alive
    await new Promise(() => {})
  } else {
    // Stdio only (default)
    await runStdioServer()
  }
}

/**
 * Global error handlers to prevent crashes
 */
process.on('uncaughtException', (error) => {
  console.error('[Server] Uncaught exception:', error)
  console.error(error.stack)
})

process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled promise rejection:', reason)
})

/**
 * Start the appropriate server mode
 */
main().catch((err) => {
  console.error('[Server] Fatal error:', err)
  process.exit(1)
})

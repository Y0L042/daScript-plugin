/**
 * daScript LSP Server - MVP-1
 *
 * Minimal entry point that wires core transport modules.
 * This version handles only basic LSP protocol (initialize, shutdown, text document sync).
 * Language features will be added incrementally in later MVPs.
 */

import { MessageReader } from './core/rpc'
import { MessageWriter } from './core/rpc'
import { LSPServer } from './core/lspServer'
import { TextDocuments } from './core/textDocuments'

/**
 * Create message reader/writer for stdin/stdout
 */
const reader = new MessageReader(process.stdin)
const writer = new MessageWriter(process.stdout)

/**
 * Create LSP server with stdio transport
 */
const server = new LSPServer({ reader, writer })

/**
 * Create text documents manager
 */
const docs = new TextDocuments()

/**
 * Register text document lifecycle handlers
 * (These are mostly no-ops for MVP-1; will be wired to compiler in MVP-2)
 */
docs.setOnDidOpen(async (params) => {
  console.log(`[Server] Document opened: ${params.textDocument.uri}`)
})

docs.setOnDidChange(async (params) => {
  console.log(`[Server] Document changed: ${params.textDocument.uri}`)
})

docs.setOnDidClose(async (params) => {
  console.log(`[Server] Document closed: ${params.textDocument.uri}`)
})

docs.setOnDidSave(async (params) => {
  console.log(`[Server] Document saved: ${params.textDocument.uri}`)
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

/**
 * Global error handlers to prevent crashes
 */
process.on('uncaughtException', (error) => {
  console.error('[FATAL] Uncaught exception:', error)
  console.error(error.stack)
  // Don't exit the process, just log the error
})

process.on('unhandledRejection', (reason, promise) => {
  console.error('[FATAL] Unhandled promise rejection:', reason)
  console.error('Promise:', promise)
  // Don't exit the process, just log the error
})

/**
 * Start the server
 */
async function main() {
  try {
    console.log('[Server] Starting daScript LSP Server (MVP-1)')
    console.log('[Server] Listening on stdin/stdout')
    await server.run()
    console.log('[Server] Shutdown complete')
  } catch (err) {
    console.error('[Server] Fatal error:', err)
    process.exit(1)
  }
}

main()

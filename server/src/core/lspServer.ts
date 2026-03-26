import { MessageReader, MessageWriter, JSONRPCMessage } from './rpc'
import {
  InitializeParams,
  InitializeResult,
  InitializedParams,
  ServerCapabilities,
  TextDocumentSyncKind,
  DidOpenTextDocumentParams,
  DidChangeTextDocumentParams,
  DidCloseTextDocumentParams,
  DidSaveTextDocumentParams,
  CompletionParams,
  HoverParams,
  DefinitionParams,
  ReferenceParams,
  DocumentSymbolParams,
  FormattingOptions,
  DocumentFormattingParams,
  CodeActionParams,
  InlayHintParams,
} from 'vscode-languageserver-protocol'

export type RequestHandler = (params: any) => Promise<any>
export type NotificationHandler = (params: any) => Promise<void>

export interface LSPServerOptions {
  reader: MessageReader
  writer: MessageWriter
  onInitialize?: (params: InitializeParams) => Promise<InitializeResult>
}

/**
 * Generic LSP server that handles JSON-RPC transport and protocol routing.
 * Does not depend on vscode-languageserver.
 */
export class LSPServer {
  private reader: MessageReader
  private writer: MessageWriter
  private requestHandlers = new Map<string, RequestHandler>()
  private notificationHandlers = new Map<string, NotificationHandler>()
  private messageId = 0
  private initialized = false
  private shutdownRequested = false

  constructor(options: LSPServerOptions) {
    this.reader = options.reader
    this.writer = options.writer

    // Register built-in handlers
    this.onRequest('initialize', this.handleInitialize.bind(this))
    this.onNotification('initialized', () => Promise.resolve())
    this.onRequest('shutdown', this.handleShutdown.bind(this))
    this.onNotification('exit', () => {
      process.exit(this.shutdownRequested ? 0 : 1)
    })

    // Register default text document handlers (to be overridden)
    this.onNotification('textDocument/didOpen', () => Promise.resolve())
    this.onNotification('textDocument/didChange', () => Promise.resolve())
    this.onNotification('textDocument/didClose', () => Promise.resolve())
    this.onNotification('textDocument/didSave', () => Promise.resolve())
  }

  /**
   * Register a request handler (method that expects a response).
   */
  onRequest(method: string, handler: RequestHandler): void {
    this.requestHandlers.set(method, handler)
  }

  /**
   * Register a notification handler (method that doesn't expect a response).
   */
  onNotification(method: string, handler: NotificationHandler): void {
    this.notificationHandlers.set(method, handler)
  }

  /**
   * Send a notification to the client (e.g., diagnostics).
   */
  sendNotification(method: string, params: any): void {
    this.writer.writeMessage({
      jsonrpc: '2.0',
      method,
      params,
    })
  }

  /**
   * Start the server and begin listening for messages.
   */
  async run(): Promise<void> {
    try {
      while (!this.shutdownRequested) {
        let message
        try {
          message = await this.reader.readMessage()
        } catch (err) {
          console.error('[Server] Error reading message:', err instanceof Error ? err.message : String(err))
          // Continue trying to read next message
          continue
        }

        if (!message) {
          // EOF
          break
        }

        try {
          await this.handleMessage(message)
        } catch (err) {
          console.error('[Server] Error handling message:', err instanceof Error ? err.message : String(err))
        }
      }
    } catch (err) {
      console.error('[Server] Fatal error in server loop:', err)
      process.exit(1)
    }
  }

  private async handleMessage(message: JSONRPCMessage): Promise<void> {
    // Request (expects a response)
    if ('method' in message && 'id' in message) {
      const handler = this.requestHandlers.get(message.method!)
      if (!handler) {
        this.writer.writeMessage({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Method not found: ${message.method}` },
        })
        return
      }

      try {
        const result = await handler(message.params)
        this.writer.writeMessage({
          jsonrpc: '2.0',
          id: message.id,
          result,
        })
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err)
        this.writer.writeMessage({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32603, message: `Internal error: ${errorMsg}` },
        })
      }
    }
    // Notification (no response expected)
    else if ('method' in message) {
      const handler = this.notificationHandlers.get(message.method!)
      if (handler) {
        try {
          await handler(message.params)
        } catch (err) {
          console.error(`Error in notification handler for ${message.method}:`, err)
        }
      }
    }
  }

  private async handleInitialize(params: InitializeParams): Promise<InitializeResult> {
    this.initialized = true
    return {
      capabilities: this.getServerCapabilities(),
      serverInfo: {
        name: 'daScript LSP',
        version: '1.0.0',
      },
    }
  }

  private async handleShutdown(): Promise<null> {
    this.shutdownRequested = true
    return null
  }

  protected getServerCapabilities(): ServerCapabilities {
    return {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: {
        triggerCharacters: ['.'],
        resolveProvider: false,
      },
      hoverProvider: true,
      definitionProvider: true,
      typeDefinitionProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
      documentFormattingProvider: true,
      codeActionProvider: {
        codeActionKinds: ['quickfix'],
      },
      inlayHintProvider: true,
      workspace: {
        workspaceFolders: {
          supported: true,
          changeNotifications: true,
        },
      },
    }
  }
}

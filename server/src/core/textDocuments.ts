import { TextDocument } from 'vscode-languageserver-textdocument'
import {
  DidOpenTextDocumentParams,
  DidChangeTextDocumentParams,
  DidCloseTextDocumentParams,
  DidSaveTextDocumentParams,
  TextDocumentItem,
} from 'vscode-languageserver-protocol'

export type DidOpenHandler = (params: DidOpenTextDocumentParams) => Promise<void>
export type DidChangeHandler = (params: DidChangeTextDocumentParams) => Promise<void>
export type DidCloseHandler = (params: DidCloseTextDocumentParams) => Promise<void>
export type DidSaveHandler = (params: DidSaveTextDocumentParams) => Promise<void>

/**
 * Manages the lifecycle and state of open text documents.
 * Handles incremental edits via TextDocument.applyEdits().
 */
export class TextDocuments {
  private documents = new Map<string, TextDocument>()
  private onDidOpen?: DidOpenHandler
  private onDidChange?: DidChangeHandler
  private onDidClose?: DidCloseHandler
  private onDidSave?: DidSaveHandler

  /**
   * Register handler for when a document is opened.
   */
  setOnDidOpen(handler: DidOpenHandler): void {
    this.onDidOpen = handler
  }

  /**
   * Register handler for when a document is modified.
   */
  setOnDidChange(handler: DidChangeHandler): void {
    this.onDidChange = handler
  }

  /**
   * Register handler for when a document is closed.
   */
  setOnDidClose(handler: DidCloseHandler): void {
    this.onDidClose = handler
  }

  /**
   * Register handler for when a document is saved.
   */
  setOnDidSave(handler: DidSaveHandler): void {
    this.onDidSave = handler
  }

  /**
   * Get an open document by URI, or undefined if not open.
   */
  get(uri: string): TextDocument | undefined {
    return this.documents.get(uri)
  }

  /**
   * Check if a document is open.
   */
  has(uri: string): boolean {
    return this.documents.has(uri)
  }

  /**
   * Get all open documents.
   */
  all(): TextDocument[] {
    return Array.from(this.documents.values())
  }

  /**
   * Process a textDocument/didOpen notification.
   */
  async handleDidOpen(params: DidOpenTextDocumentParams): Promise<void> {
    const { uri, languageId, version, text } = params.textDocument
    const doc = TextDocument.create(uri, languageId, version, text)
    this.documents.set(uri, doc)

    if (this.onDidOpen) {
      await this.onDidOpen(params)
    }
  }

  /**
   * Process a textDocument/didChange notification.
   * Applies incremental edits to the document via TextDocument.applyEdits().
   */
  async handleDidChange(params: DidChangeTextDocumentParams): Promise<void> {
    const { uri, version } = params.textDocument
    const doc = this.documents.get(uri)
    if (!doc) {
      console.warn(`Received didChange for unknown document: ${uri}`)
      return
    }

    let updatedDoc = doc

    // Apply incremental edits
    for (const change of params.contentChanges) {
      if ('range' in change && change.range) {
        // Incremental change: apply edits and recreate with new version
        TextDocument.applyEdits(updatedDoc, [
          {
            range: change.range,
            newText: change.text,
          },
        ])
        // Recreate document with new version to reflect the update
        updatedDoc = TextDocument.create(uri, updatedDoc.languageId, version, updatedDoc.getText())
      } else {
        // Full document change
        updatedDoc = TextDocument.create(uri, updatedDoc.languageId, version, change.text)
      }
    }

    // Store updated document
    this.documents.set(uri, updatedDoc)

    if (this.onDidChange) {
      await this.onDidChange(params)
    }
  }

  /**
   * Process a textDocument/didClose notification.
   */
  async handleDidClose(params: DidCloseTextDocumentParams): Promise<void> {
    const { uri } = params.textDocument
    this.documents.delete(uri)

    if (this.onDidClose) {
      await this.onDidClose(params)
    }
  }

  /**
   * Process a textDocument/didSave notification.
   */
  async handleDidSave(params: DidSaveTextDocumentParams): Promise<void> {
    if (this.onDidSave) {
      await this.onDidSave(params)
    }
  }
}

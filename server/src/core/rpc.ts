import { Readable, Writable } from 'stream'

export interface JSONRPCMessage {
  jsonrpc: '2.0'
  id?: string | number | null
  method?: string
  params?: any
  result?: any
  error?: { code: number; message: string; data?: any }
}

/**
 * Reads LSP JSON-RPC messages from a readable stream (stdin).
 * Parses Content-Length headers and emits complete message objects.
 */
export class MessageReader {
  private buffer = ''

  constructor(private readable: Readable) {
    this.readable.setEncoding('utf-8')
  }

  /**
   * Read the next message from the stream.
   * Returns a promise that resolves when a complete message is received.
   */
  async readMessage(): Promise<JSONRPCMessage | null> {
    return new Promise((resolve, reject) => {
      const onData = (chunk: string) => {
        try {
          this.buffer += chunk
          const msg = this.tryParseMessage()
          if (msg) {
            this.readable.removeListener('data', onData)
            this.readable.removeListener('error', onError)
            this.readable.removeListener('end', onEnd)
            resolve(msg)
          }
        } catch (err) {
          this.readable.removeListener('data', onData)
          this.readable.removeListener('error', onError)
          this.readable.removeListener('end', onEnd)
          reject(err)
        }
      }

      const onError = (err: any) => {
        this.readable.removeListener('data', onData)
        reject(err)
      }

      const onEnd = () => {
        this.readable.removeListener('data', onData)
        this.readable.removeListener('error', onError)
        resolve(null) // EOF
      }

      this.readable.on('data', onData)
      this.readable.on('error', onError)
      this.readable.once('end', onEnd)
    })
  }

  private tryParseMessage(): JSONRPCMessage | null {
    const headerEndIdx = this.buffer.indexOf('\r\n\r\n')
    if (headerEndIdx === -1) {
      return null // Not yet complete
    }

    const headerSection = this.buffer.substring(0, headerEndIdx)
    const lines = headerSection.split('\r\n')
    let contentLength = -1

    for (const line of lines) {
      if (line.startsWith('Content-Length: ')) {
        contentLength = parseInt(line.substring('Content-Length: '.length), 10)
        break
      }
    }

    if (contentLength === -1) {
      throw new Error('Missing Content-Length header')
    }

    const contentStart = headerEndIdx + 4
    const contentEnd = contentStart + contentLength

    if (this.buffer.length < contentEnd) {
      return null // Not yet complete
    }

    const content = this.buffer.substring(contentStart, contentEnd)
    this.buffer = this.buffer.substring(contentEnd)

    try {
      return JSON.parse(content) as JSONRPCMessage
    } catch (e) {
      throw new Error(`Failed to parse JSON-RPC message: ${e}`)
    }
  }
}

/**
 * Writes LSP JSON-RPC messages to a writable stream (stdout).
 * Automatically adds Content-Length headers and proper framing.
 */
export class MessageWriter {
  constructor(private writable: Writable) {}

  writeMessage(message: JSONRPCMessage): void {
    const content = JSON.stringify(message)
    const contentLength = Buffer.byteLength(content, 'utf-8')
    const header = `Content-Length: ${contentLength}\r\n\r\n`

    this.writable.write(header + content, 'utf-8')
  }
}

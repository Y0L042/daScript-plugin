import { ChildProcess } from 'child_process'

interface ActiveEntry {
  version: number
  child?: ChildProcess
}

interface PendingEntry {
  key: string
  version: number
  run: () => void
}

/**
 * Manages concurrent compiler validation processes.
 * - Cancels and kills the in-progress process for a URI when a newer request arrives.
 * - Limits global concurrency to maxConcurrency simultaneous compiler processes.
 */
export class ValidationQueue {
  private active = new Map<string, ActiveEntry>()
  private pending: PendingEntry[] = []
  maxConcurrency: number

  constructor(maxConcurrency = 4) {
    this.maxConcurrency = maxConcurrency
  }

  get runningCount(): number { return this.active.size }
  get queuedCount(): number { return this.pending.length }

  /**
   * Enqueue a validation task for `key` at document `version`.
   * Cancels any existing task for the same key (killing its process).
   * `work` receives a `registerProcess` callback; call it as soon as the child
   * process is spawned so it can be killed if a newer request arrives.
   */
  async enqueue(
    key: string,
    version: number,
    work: (registerProcess: (child: ChildProcess) => void) => Promise<void>
  ): Promise<void> {
    this.cancelKey(key)

    return new Promise<void>((resolve, reject) => {
      const entry: ActiveEntry = { version }

      const run = () => {
        this.active.set(key, entry)

        work((child) => {
          if (this.active.get(key) === entry) {
            entry.child = child
          } else {
            // Cancelled while the process was being spawned — kill immediately.
            if (!child.killed) child.kill('SIGKILL')
          }
        })
          .then(resolve, reject)
          .finally(() => {
            if (this.active.get(key) === entry) this.active.delete(key)
            this._startPending()
          })
      }

      this.pending.push({ key, version, run })
      this._startPending()
    })
  }

  /** Kill and remove any active or pending task for `key`. */
  private cancelKey(key: string): void {
    const entry = this.active.get(key)
    if (entry) {
      if (entry.child && !entry.child.killed) entry.child.kill('SIGKILL')
      this.active.delete(key)
      this._startPending()
    }
    const idx = this.pending.findIndex(p => p.key === key)
    if (idx !== -1) this.pending.splice(idx, 1)
  }

  private _startPending(): void {
    while (this.active.size < this.maxConcurrency && this.pending.length > 0) {
      this.pending.shift()!.run()
    }
  }

  /** Kill all running processes and clear the queue. */
  cancelAll(): void {
    for (const entry of this.active.values()) {
      if (entry.child && !entry.child.killed) entry.child.kill('SIGKILL')
    }
    this.active.clear()
    this.pending = []
  }

  setMaxConcurrency(maxConcurrency: number): void {
    this.maxConcurrency = maxConcurrency
    this._startPending()
  }
}

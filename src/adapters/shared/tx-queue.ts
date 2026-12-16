// One connection, one transaction at a time. SQLite and DuckDB run every
// statement on a single connection, so a second BEGIN while one is open fails
// with "cannot start a transaction within a transaction". Queueing makes two
// concurrent transactions run one after the other instead.
import { ambientSessionsSupported } from '../../session-context';

export class TxQueue {
  private tail: Promise<void> = Promise.resolve();
  private depth = 0;

  get active(): boolean {
    return this.depth > 0;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    await prev;
    this.depth++;
    try {
      return await fn();
    } finally {
      this.depth--;
      release();
    }
  }

  /**
   * Run a statement that carries no session. While a transaction holds the
   * connection, such a statement would run inside it and be rolled back with
   * it, so it waits its turn. Code inside the transaction always carries the
   * session (passed, or ambient through async context); where async context
   * is missing (a browser) the two cannot be told apart and it runs at once.
   */
  gate<T>(session: unknown, fn: () => Promise<T>): Promise<T> {
    if (session !== undefined || this.depth === 0 || !ambientSessionsSupported()) return fn();
    return this.run(fn);
  }
}

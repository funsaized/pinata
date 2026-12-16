// Serialize both success and failure without retaining the last caller.
// A settled promise can still hold its creator's AsyncLocalStorage context.
export class SerialQueue {
  private tail?: Promise<void>;

  get pending(): Promise<void> {
    return this.tail ?? Promise.resolve();
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    const release = () => {
      if (this.tail === turn) this.tail = undefined;
    };
    // The caller gets the error. The next operation can still inspect the
    // run or perform explicit reconciliation after the failed write.
    const turn = result.then(release, release);
    this.tail = turn;
    return result;
  }
}

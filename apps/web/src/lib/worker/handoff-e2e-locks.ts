/** 同じ端末の SW とページが共有する Web Lock（排他・ifAvailable）。ブラウザが SW を止めたときの強制解放もできる。 */
export class SharedLocks {
  private readonly held = new Set<string>();
  readonly log: string[] = [];

  request = async <T>(
    name: string,
    _options: { ifAvailable: true },
    callback: (lock: object | null) => Promise<T>,
  ): Promise<T> => {
    if (this.held.has(name)) return callback(null);
    this.held.add(name);
    this.log.push("lock");
    try {
      return await callback({});
    } finally {
      if (this.held.delete(name)) this.log.push("unlock");
    }
  };

  /** ブラウザが SW を止めた: コールバックの完了を待たずにロックだけが空く。 */
  forceRelease(name: string): void {
    if (this.held.delete(name)) this.log.push("unlock(forced)");
  }

  get free(): boolean {
    return this.held.size === 0;
  }
}

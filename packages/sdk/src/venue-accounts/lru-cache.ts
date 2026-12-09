// Bounded least-recently-used cache with O(1) get, set, and eviction.
// A Map keeps the key lookup; a doubly-linked list keeps recency. Evicting through
// `Map.keys().next()` is avoided because V8 can scan deleted leading slots under churn.

interface LruNode<K, V> {
  key: K;
  value: V;
  prev: LruNode<K, V> | undefined;
  next: LruNode<K, V> | undefined;
}

export class LruCache<K, V> {
  private readonly nodes = new Map<K, LruNode<K, V>>();
  // head is the most recently used entry; tail is the least recently used entry.
  private head: LruNode<K, V> | undefined;
  private tail: LruNode<K, V> | undefined;

  constructor(private readonly maxEntries: number) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('LruCache maxEntries must be a positive safe integer');
    }
  }

  get size(): number {
    return this.nodes.size;
  }

  /** Return the value and mark it most recently used. */
  get(key: K): V | undefined {
    const node = this.nodes.get(key);
    if (!node) return undefined;
    this.unlink(node);
    this.linkFront(node);
    return node.value;
  }

  /** Insert or update a value as most recently used, evicting the oldest entry when full. */
  set(key: K, value: V): void {
    const existing = this.nodes.get(key);
    if (existing) {
      existing.value = value;
      this.unlink(existing);
      this.linkFront(existing);
      return;
    }
    if (this.nodes.size >= this.maxEntries && this.tail) {
      const oldest = this.tail;
      this.unlink(oldest);
      this.nodes.delete(oldest.key);
    }
    const node: LruNode<K, V> = { key, value, prev: undefined, next: undefined };
    this.nodes.set(key, node);
    this.linkFront(node);
  }

  /** Keys from most to least recently used, without changing recency. */
  keys(): K[] {
    const keys: K[] = [];
    for (let node = this.head; node !== undefined; node = node.next) keys.push(node.key);
    return keys;
  }

  private unlink(node: LruNode<K, V>): void {
    if (node.prev) node.prev.next = node.next;
    else this.head = node.next;
    if (node.next) node.next.prev = node.prev;
    else this.tail = node.prev;
    node.prev = undefined;
    node.next = undefined;
  }

  private linkFront(node: LruNode<K, V>): void {
    node.prev = undefined;
    node.next = this.head;
    if (this.head) this.head.prev = node;
    else this.tail = node;
    this.head = node;
  }
}

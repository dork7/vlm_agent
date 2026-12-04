import type { ObjectId } from "mongodb";

type Queue = Map<string, Promise<void>>;
const queues = new WeakMap<object, Queue>();

/** Serialize related multi-document writes within the Assignment service process. */
export async function ownerWrite<T>(scope: object, ownerId: ObjectId | string, operation: () => Promise<T>): Promise<T> {
  const queue = queues.get(scope) ?? new Map();
  queues.set(scope, queue);
  const key = String(ownerId);
  const result = (queue.get(key) ?? Promise.resolve()).then(operation);
  const tail = result.then(() => {}, () => {});
  queue.set(key, tail);
  try {
    return await result;
  } finally {
    if (queue.get(key) === tail) queue.delete(key);
  }
}


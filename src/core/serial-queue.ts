export type SerialQueue = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * 串行任务队列：任务按提交顺序逐个执行，前一个失败不会阻塞后续任务。
 * 用于把并发的修改类 IPC 请求收敛为单通道，避免重复注册计划任务、
 * 并发拉起提权 helper 等副作用叠加。
 */
export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

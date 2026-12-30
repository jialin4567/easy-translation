/**
 * 水合/外部同步期间跳过持久化写回的保护器。
 *
 * 工作区初始化或收到配置导入/桌面端 Vault 水合事件时，会把 localStorage 读入 React 状态；
 * 这类“来自存储的状态赋值”不应再次触发保存副作用（尤其是不能把旧的完整快照写回桌面端权威 Vault）。
 * 只有真实用户编辑产生的全新状态对象才应持久化。
 */
export interface HydrationPersistGuard<T> {
  /** 标记刚从未持久化来源载入的状态对象。 */
  markHydrated(value: T): void;
  /** 当前状态是否应触发保存副作用。 */
  shouldPersist(value: T): boolean;
}

export function createHydrationPersistGuard<T>(): HydrationPersistGuard<T> {
  let hydratedValue: T | undefined;
  let hasHydrated = false;
  return {
    markHydrated(value: T): void {
      hydratedValue = value;
      hasHydrated = true;
    },
    shouldPersist(value: T): boolean {
      return !hasHydrated || !Object.is(value, hydratedValue);
    },
  };
}

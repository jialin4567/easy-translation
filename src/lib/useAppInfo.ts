import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  getAppInfo,
  getEffectiveCustomFontDirs,
  isTauriRuntime,
  type AppInfo,
} from './tauri';

type AppInfoListener = (info: AppInfo | null) => void;

export interface AppInfoSnapshot {
  appInfo: AppInfo | null;
  loadedOnce: boolean;
}

let cachedAppInfo: AppInfo | null = null;
let hasCachedAppInfo = false;
let cachedAppInfoRequest: Promise<AppInfo | null> | null = null;
let cacheGeneration = 0;
let appInfoSnapshot: AppInfoSnapshot = { appInfo: null, loadedOnce: false };
const listeners = new Set<AppInfoListener>();

function notifyListeners(info: AppInfo | null): void {
  for (const listener of [...listeners]) {
    try {
      listener(info);
    } catch {
      // 单个订阅者异常不应影响其他订阅者
    }
  }
}

/** 发布外部 store 快照；仅在内容变化时通知订阅者，避免无意义重渲染。 */
function publishSnapshot(loadedOnce: boolean): void {
  const nextAppInfo = hasCachedAppInfo ? cachedAppInfo : null;
  if (appInfoSnapshot.appInfo === nextAppInfo && appInfoSnapshot.loadedOnce === loadedOnce) {
    return;
  }
  appInfoSnapshot = { appInfo: nextAppInfo, loadedOnce };
  notifyListeners(nextAppInfo);
}

function subscribeAppInfo(listener: AppInfoListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAppInfoSnapshot(): AppInfoSnapshot {
  return appInfoSnapshot;
}

function commitAppInfo(info: AppInfo): void {
  cachedAppInfo = info;
  hasCachedAppInfo = true;
  cachedAppInfoRequest = Promise.resolve(info);
  publishSnapshot(true);
}

/** 清除 AppInfo 缓存并使所有旧的在途请求失效（供测试或需要重新拉取时使用）。 */
export function resetAppInfoCache(): void {
  const hadCachedInfo = hasCachedAppInfo || cachedAppInfo !== null;
  cacheGeneration += 1;
  cachedAppInfo = null;
  hasCachedAppInfo = false;
  cachedAppInfoRequest = null;
  if (hadCachedInfo) {
    publishSnapshot(true);
  }
}

/**
 * 立即写入最新 AppInfo：递增 generation 使任何更早的在途请求失效，
 * 并同步通知所有已挂载订阅者。
 */
export function updateAppInfoCache(nextInfo: AppInfo): void {
  cacheGeneration += 1;
  commitAppInfo(nextInfo);
}

/**
 * 仅在 Tauri 运行时请求一次 `app_info`，多页面复用同一请求；
 * 非 Tauri 环境或请求失败时安全回退 `null`，不抛错。
 */
export function loadAppInfoOnce(): Promise<AppInfo | null> {
  if (!isTauriRuntime()) return Promise.resolve(null);
  if (cachedAppInfoRequest) return cachedAppInfoRequest;
  const startedGeneration = cacheGeneration;
  const request = getAppInfo()
    .then((info) => {
      if (cacheGeneration !== startedGeneration) {
        return cachedAppInfo;
      }
      commitAppInfo(info);
      return info;
    })
    .catch(() => {
      if (cacheGeneration !== startedGeneration) {
        return cachedAppInfo;
      }
      cachedAppInfoRequest = null;
      publishSnapshot(true);
      return null;
    });
  cachedAppInfoRequest = request;
  return request;
}

/**
 * 强制重新请求 `app_info`：递增 generation 使旧请求失效，
 * 仅当 generation 未在期间变化时才写入缓存并通知订阅者。
 */
export function refreshAppInfo(): Promise<AppInfo | null> {
  if (!isTauriRuntime()) return Promise.resolve(null);
  cacheGeneration += 1;
  const startedGeneration = cacheGeneration;
  const request = getAppInfo()
    .then((info) => {
      if (cacheGeneration !== startedGeneration) {
        return cachedAppInfo;
      }
      commitAppInfo(info);
      return info;
    })
    .catch(() => {
      if (cacheGeneration !== startedGeneration) {
        return cachedAppInfo;
      }
      cachedAppInfoRequest = null;
      publishSnapshot(true);
      return null;
    });
  cachedAppInfoRequest = request;
  return request;
}

export interface AppInfoState {
  appInfo: AppInfo | null;
  fontDirs: string[];
  defaultCustomFontsDir: string;
  isCustomFontsDirOverridden: boolean;
  isTauri: boolean;
  loading: boolean;
  refreshAppInfo: () => Promise<AppInfo | null>;
  updateAppInfo: (nextInfo: AppInfo) => void;
}

/** 读取当前运行时的 AppInfo 与生效的自定义字体目录列表。 */
export function useAppInfo(): AppInfoState {
  const [isTauri] = useState<boolean>(() => isTauriRuntime());
  const snapshot = useSyncExternalStore(
    subscribeAppInfo,
    getAppInfoSnapshot,
    getAppInfoSnapshot,
  );
  const appInfo = snapshot.appInfo;
  const loading = isTauri && !snapshot.loadedOnce;

  useEffect(() => {
    if (!isTauri || hasCachedAppInfo || cachedAppInfoRequest) return;
    void loadAppInfoOnce();
  }, [isTauri]);

  const fontDirs = useMemo(() => getEffectiveCustomFontDirs(appInfo), [appInfo]);
  const defaultCustomFontsDir = appInfo?.defaultCustomFontsDir ?? '';
  const isCustomFontsDirOverridden = Boolean(appInfo?.customFontsDirOverridden);
  const updateAppInfo = useCallback((nextInfo: AppInfo) => {
    updateAppInfoCache(nextInfo);
  }, []);

  return {
    appInfo,
    fontDirs,
    defaultCustomFontsDir,
    isCustomFontsDirOverridden,
    isTauri,
    loading,
    refreshAppInfo,
    updateAppInfo,
  };
}

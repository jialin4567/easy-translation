import { useEffect, useMemo, useState } from 'react';
import {
  getAppInfo,
  getEffectiveCustomFontDirs,
  isTauriRuntime,
  type AppInfo,
} from './tauri';

let cachedAppInfoRequest: Promise<AppInfo | null> | null = null;

/** 清除 AppInfo 请求缓存（供测试或需要重新拉取时使用）。 */
export function resetAppInfoCache(): void {
  cachedAppInfoRequest = null;
}

/**
 * 仅在 Tauri 运行时请求一次 `app_info`，多页面复用同一请求；
 * 非 Tauri 环境或请求失败时安全回退 `null`，不抛错。
 */
export function loadAppInfoOnce(): Promise<AppInfo | null> {
  if (!isTauriRuntime()) return Promise.resolve(null);
  if (!cachedAppInfoRequest) {
    cachedAppInfoRequest = getAppInfo().catch(() => {
      cachedAppInfoRequest = null;
      return null;
    });
  }
  return cachedAppInfoRequest;
}

export interface AppInfoState {
  appInfo: AppInfo | null;
  fontDirs: string[];
  isTauri: boolean;
  loading: boolean;
}

/** 读取当前运行时的 AppInfo 与生效的自定义字体目录列表。 */
export function useAppInfo(): AppInfoState {
  const [isTauri] = useState<boolean>(() => isTauriRuntime());
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [loading, setLoading] = useState<boolean>(isTauri);

  useEffect(() => {
    if (!isTauri) return;
    let cancelled = false;
    void loadAppInfoOnce().then((info) => {
      if (cancelled) return;
      setAppInfo(info);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [isTauri]);

  const fontDirs = useMemo(() => getEffectiveCustomFontDirs(appInfo), [appInfo]);
  return { appInfo, fontDirs, isTauri, loading };
}

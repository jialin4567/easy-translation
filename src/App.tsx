import { useEffect } from 'react';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { PipelineHeader } from '@/components/PipelineHeader';
import { PipelineUiProvider } from '@/components/PipelineUiContext';
import { RouteErrorBoundary } from '@/components/RouteErrorBoundary';
import {
  bootstrapDesktopVaultAndPresets,
  startDesktopVaultConfigSync,
} from '@/lib/llm/desktopVaultBridge';
import { CleanerWorkspace } from '@/modules/cleaner/CleanerWorkspace';
import { TranslatorWorkspace } from '@/modules/translator/TranslatorWorkspace';
import { AssWorkspace } from '@/modules/ass-converter/AssWorkspace';
import { AssToPgsWorkspace } from '@/modules/ass-to-pgs/AssToPgsWorkspace';

// HashRouter keeps desktop (Tauri WebView) refreshes and deep links free of 404s.
export function App() {
  useEffect(() => {
    // 外部配置导入后把 localStorage 新状态重新同步到桌面端权威存储；水合事件自动忽略。
    const stopConfigSync = startDesktopVaultConfigSync();
    void bootstrapDesktopVaultAndPresets();
    return stopConfigSync;
  }, []);

  return (
    <HashRouter>
      <PipelineUiProvider>
        <PipelineHeader />
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <Routes>
            <Route path="/" element={<Navigate to="/clean" replace />} />
            <Route path="/clean" element={<CleanerWorkspace />} />
            <Route path="/translate" element={<TranslatorWorkspace />} />
            <Route path="/srt-to-ass" element={<AssWorkspace />} />
            <Route
              path="/ass-to-pgs"
              element={
                <RouteErrorBoundary>
                  <AssToPgsWorkspace />
                </RouteErrorBoundary>
              }
            />
            <Route path="*" element={<Navigate to="/clean" replace />} />
          </Routes>
        </div>
      </PipelineUiProvider>
    </HashRouter>
  );
}

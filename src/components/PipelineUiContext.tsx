'use client';

import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';

export type StepKey = 'clean' | 'translate' | 'srt-to-ass' | 'ass-to-pgs';
export type UiScale = 1 | 1.1 | 1.25;

interface StepSummary {
  completed: boolean;
  fileCount: number;
}

/** 顶栏「更多」浮层中由当前页面注入的次级操作。 */
export interface HeaderMenuAction {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
}

/** 当前页面注入顶栏右侧的操作配置。 */
export interface HeaderActions {
  /** 注入来源路由；只有与当前路径一致时才会渲染，避免跨页残留。 */
  ownerPath?: string;
  /** 顶栏右侧的主操作区（如清理页的主按钮组）。 */
  primary?: ReactNode;
  /** 「···」更多菜单中的页面次级操作。 */
  menu?: HeaderMenuAction[];
}

interface PipelineUiContextValue {
  uiScale: UiScale;
  setUiScale: (scale: UiScale) => void;
  steps: Record<StepKey, StepSummary>;
  markStepStatus: (step: StepKey, completed: boolean, fileCount: number) => void;
  headerActions: HeaderActions | null;
  setHeaderActions: (actions: HeaderActions | null) => void;
  /** 仅当当前注入来源与 ownerPath 一致时才清空；省略时强制清空。 */
  clearHeaderActions: (ownerPath?: string) => void;
}

const SCALE_STORAGE_KEY = 'subtitle_pipeline_ui_scale_v1';

const DEFAULT_STEPS: Record<StepKey, StepSummary> = {
  clean: { completed: false, fileCount: 0 },
  translate: { completed: false, fileCount: 0 },
  'srt-to-ass': { completed: false, fileCount: 0 },
  'ass-to-pgs': { completed: false, fileCount: 0 },
};

const PipelineUiContext = createContext<PipelineUiContextValue | null>(null);

export function PipelineUiProvider({ children }: { children: ReactNode }) {
  const [uiScale, setUiScaleState] = useState<UiScale>(1);
  const [steps, setSteps] = useState<Record<StepKey, StepSummary>>(DEFAULT_STEPS);
  const [headerActions, setHeaderActionsState] = useState<HeaderActions | null>(null);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SCALE_STORAGE_KEY);
      if (saved === '1' || saved === '1.1' || saved === '1.25') {
        const parsed = Number(saved) as UiScale;
        queueMicrotask(() => setUiScaleState(parsed));
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    document.documentElement.style.setProperty('--ui-scale', String(uiScale));
  }, [uiScale]);

  const setUiScale = useCallback((scale: UiScale) => {
    setUiScaleState(scale);
    try {
      window.localStorage.setItem(SCALE_STORAGE_KEY, String(scale));
    } catch {
      // ignore
    }
  }, []);

  const markStepStatus = useCallback((step: StepKey, completed: boolean, fileCount: number) => {
    setSteps((prev) => {
      const curr = prev[step];
      if (curr.completed === completed && curr.fileCount === fileCount) return prev;
      return {
        ...prev,
        [step]: { completed, fileCount },
      };
    });
  }, []);

  const setHeaderActions = useCallback((actions: HeaderActions | null) => {
    setHeaderActionsState(actions);
  }, []);

  const clearHeaderActions = useCallback((ownerPath?: string) => {
    setHeaderActionsState((prev) =>
      !ownerPath || prev?.ownerPath === ownerPath ? null : prev,
    );
  }, []);

  const value = useMemo<PipelineUiContextValue>(
    () => ({
      uiScale,
      setUiScale,
      steps,
      markStepStatus,
      headerActions,
      setHeaderActions,
      clearHeaderActions,
    }),
    [
      uiScale,
      setUiScale,
      steps,
      markStepStatus,
      headerActions,
      setHeaderActions,
      clearHeaderActions,
    ],
  );

  return <PipelineUiContext.Provider value={value}>{children}</PipelineUiContext.Provider>;
}

export function usePipelineUi() {
  const ctx = useContext(PipelineUiContext);
  if (!ctx) {
    throw new Error('usePipelineUi must be used within PipelineUiProvider');
  }
  return ctx;
}

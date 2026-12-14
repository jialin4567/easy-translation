import type { Metadata, Viewport } from 'next';
import { PipelineHeader } from '@/components/PipelineHeader';
import { PipelineUiProvider } from '@/components/PipelineUiContext';
import { serif } from './fonts';
import './globals.css';

export const metadata: Metadata = {
  title: '字幕工坊 — 一站式字幕处理工作台',
  description: '听障清理 / AI 审阅 / 歌词后置 → 大模型批量翻译 → SRT 转 ASS → ASS 转 PGS',
};

export const viewport: Viewport = {
  colorScheme: 'dark',
  themeColor: '#15130F',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" className={`dark ${serif.variable}`}>
      <body className="flex h-screen flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)] antialiased">
        <PipelineUiProvider>
          <PipelineHeader />
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
        </PipelineUiProvider>
      </body>
    </html>
  );
}

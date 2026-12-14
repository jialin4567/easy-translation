'use client';

import { Link } from 'react-router-dom';

const PREREQUISITE_STEPS = [
  { num: '①', title: '清理与审阅', desc: '听障标记清理 · 歌词后置', href: '/clean' },
  { num: '②', title: '大模型翻译', desc: '双语对齐与导出', href: '/translate' },
  { num: '③', title: 'SRT 转 ASS', desc: '样式预览与 .ass 导出', href: '/srt-to-ass' },
];

export function PrereqNav() {
  return (
    <section aria-labelledby="pgs-prereq-heading" className="mt-5 border-t border-line-soft pt-4">
      <h2 id="pgs-prereq-heading" className="text-[0.875rem] font-semibold text-fg compact:hidden">
        前置步骤
      </h2>
      <nav aria-label="前置就绪步骤" className="mt-2 space-y-1.5">
        {PREREQUISITE_STEPS.map((step) => (
          <Link
            key={step.href}
            to={step.href}
            className="group flex items-start gap-2.5 rounded-lg border border-line-soft bg-elevated/40 px-2.5 py-2 transition-colors hover:border-line hover:bg-elevated"
          >
            <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-line bg-panel font-mono text-[0.75rem] text-fg-dim group-hover:text-accent">
              {step.num}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[0.8125rem] font-semibold text-fg">{step.title}</span>
              <span className="mt-0.5 block text-[0.72rem] text-fg-dim">{step.desc}</span>
            </span>
            <span
              aria-hidden="true"
              className="mt-1 text-[0.8125rem] text-fg-faint transition-colors group-hover:text-accent"
            >
              →
            </span>
          </Link>
        ))}

        <div className="flex items-start gap-2.5 rounded-lg border border-accent/55 bg-accent-dim/45 px-2.5 py-2">
          <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-accent/55 bg-accent-dim font-mono text-[0.75rem] font-semibold text-accent">
            ④
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-[0.8125rem] font-semibold text-accent">
              ASS 转 PGS
              <span className="rounded bg-accent-dim px-1.5 py-0.5 text-[0.68rem] font-medium text-accent-soft">
                当前
              </span>
            </span>
            <span className="mt-0.5 block text-[0.72rem] text-fg-dim">蓝光图形字幕 .sup</span>
          </span>
        </div>
      </nav>
    </section>
  );
}

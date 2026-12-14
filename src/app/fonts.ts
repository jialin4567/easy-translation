import localFont from 'next/font/local';

export const serif = localFont({
  src: [{ path: './fonts/NotoSerifSC-700-subset.woff2', weight: '700', style: 'normal' }],
  variable: '--font-noto-serif-sc',
  display: 'swap',
  preload: true,
  adjustFontFallback: false,
  fallback: [
    'Songti SC',
    'STSong',
    'Source Han Serif SC',
    'Noto Serif CJK SC',
    'SimSun',
    'Georgia',
    'serif',
  ],
});

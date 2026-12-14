import type { NextConfig } from 'next';

const devAllowedOrigins = process.env.DEV_ALLOWED_ORIGINS
  ? process.env.DEV_ALLOWED_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : undefined;

const nextConfig: NextConfig = {
  output: 'standalone',
  images: { unoptimized: true },
  ...(devAllowedOrigins && devAllowedOrigins.length > 0
    ? { allowedDevOrigins: devAllowedOrigins }
    : {}),
};

export default nextConfig;

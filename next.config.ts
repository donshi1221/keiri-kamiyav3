import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // heic-convert は内部で libheif-js の wasm を Node.js の fs 経由で読み込むため、
  // Server Components のバンドル対象から外し、native require で読ませる
  // （node_modules/next/dist/docs/.../serverExternalPackages.md 参照。pdf-parse と同じ理由）。
  serverExternalPackages: ['pdf-parse', 'heic-convert'],
  // 給与明細のPDFは lib/fonts の日本語フォントを実行時に fs で読む（lib/payroll-slip-pdf.ts）。
  // 読み込みパスが実行時に決まるため自動の追跡では拾われず、明細をPDFにする2つのAPIへ明示的に同梱する
  // （node_modules/next/dist/docs/01-app/03-api-reference/05-config/01-next-config-js/output.md 参照）。
  outputFileTracingIncludes: {
    '/api/checklist/payroll/\\[id\\]': ['./lib/fonts/*.ttf'],
    '/api/payroll/\\[id\\]/drive': ['./lib/fonts/*.ttf'],
  },
};

export default nextConfig;

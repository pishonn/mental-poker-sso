export const FRAME_HEADERS: Readonly<Record<string, string>>;
export const SERVER_POLICY: Readonly<{ host: string; strictPort: boolean; cors: false; headers: Readonly<Record<string, string>> }>;
export const PREVIEW_POLICY: Readonly<{ strictPort: boolean; cors: false; headers: Readonly<Record<string, string>> }>;

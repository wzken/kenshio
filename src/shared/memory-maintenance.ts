export type MaintenanceModule = 'recall' | 'retention' | 'episodes' | 'reconciliation' | 'timezone' | 'portrait' | 'connection' | 'care';
export interface MaintenanceTarget { module: MaintenanceModule; seq?: number }
export interface MaintenanceRow extends MaintenanceTarget {
  title: string;
  state: 'default' | 'ok' | 'invalid';
  detail: string;
  impact?: string;
}
export interface MaintenanceReport {
  scopeKey: string | null;
  checkedAt: number;
  structure: boolean;
  rows: MaintenanceRow[];
  next: number | null;
  history: (MaintenanceTarget & { at: number })[];
}
export interface MaintenancePreview {
  scopeKey: string;
  ticket: string;
  expiresAt: number;
  row: MaintenanceRow;
}

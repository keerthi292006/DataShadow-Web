export interface OfflineStatus {
  readonly online: boolean;
}

export function getOfflineStatus(): OfflineStatus {
  return { online: typeof navigator !== 'undefined' ? navigator.onLine : true };
}

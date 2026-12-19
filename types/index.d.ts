export type Status = {
  active: boolean;
  connected: boolean;
  queued: number;
  revision: number;
  muted?: boolean;
  version?: string;
};
declare module 'claude-code' {
  interface PluginState {
    t2a: { console: Status };
  }
}

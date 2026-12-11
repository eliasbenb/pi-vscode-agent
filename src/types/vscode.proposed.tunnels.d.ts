declare module "vscode" {
  /** The subset of VS Code's proposed tunnels API used to name Pi's automatic forward. */
  export interface TunnelOptions {
    remoteAddress: { host: string; port: number };
    label?: string;
    privacy?: string;
  }

  export interface Tunnel {
    remoteAddress: { host: string; port: number };
    localAddress: { host: string; port: number } | string;
    public?: boolean;
    privacy?: string;
  }

  export namespace workspace {
    export function openTunnel(options: TunnelOptions): Thenable<Tunnel>;
  }
}

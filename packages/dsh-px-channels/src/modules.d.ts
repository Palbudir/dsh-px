declare module 'ws' {
  export interface WsClient {
    on(event: string, listener: (...args: unknown[]) => void): void
    removeAllListeners(): void
    send(data: string): void
    terminate(): void
  }
  export interface WsConstructor {
    new (url: string, options?: Record<string, unknown>): WsClient
  }
  const WebSocket: WsConstructor
  export default WebSocket
}

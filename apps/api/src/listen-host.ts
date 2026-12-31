// Address the API binds to. Loopback unless HOST says otherwise: a deployment usually sits behind a reverse proxy or tunnel on
// 127.0.0.1:3000 and must not become reachable on the LAN or a VPN just because an env file omits HOST.
export function resolveListenHost(env: NodeJS.ProcessEnv): string {
  return env.HOST ?? '127.0.0.1';
}

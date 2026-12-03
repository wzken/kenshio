export type SandboxDriverMode = 'auto' | 'local' | 'sidecar';

export function sandboxDriverMode(value: unknown): SandboxDriverMode {
  return value === 'local' || value === 'sidecar' ? value : 'auto';
}

export function selectSandboxDriver(value: unknown, env: NodeJS.ProcessEnv = process.env): 'local' | 'sidecar-http' {
  const mode = sandboxDriverMode(value);
  return mode === 'sidecar' || (mode === 'auto' && env.KENSHIO_SANDBOX_URL?.trim() && env.KENSHIO_SANDBOX_TOKEN?.trim())
    ? 'sidecar-http' : 'local';
}

export function sandboxSidecarEndpoint(route: 'exec' | 'health', env: NodeJS.ProcessEnv = process.env) {
  const base = env.KENSHIO_SANDBOX_URL?.trim();
  const token = env.KENSHIO_SANDBOX_TOKEN?.trim();
  if (!base || !token) return undefined;
  try {
    const url = new URL(base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    url.hash = '';
    url.search = '';
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/${route}`;
    return { endpoint: url.toString(), token };
  } catch {
    return undefined;
  }
}

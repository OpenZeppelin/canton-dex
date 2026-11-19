export async function getJson(baseUrl: string, path: string): Promise<unknown> {
  const response = await fetch(baseUrl.replace(/\/$/, '') + path, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`DEX API request failed (HTTP ${String(response.status)})`);
  }
  return response.json();
}

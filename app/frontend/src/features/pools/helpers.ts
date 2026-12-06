export const poolLoadErrorMessage = 'Could not load pools';
export const poolsLoadingMessage = 'Loading pools…';

export function getPoolAccessLabel(hasPoolAccess: boolean, catalogueError?: Error) {
  if (catalogueError) return 'Access unavailable';
  return hasPoolAccess ? 'Access approved' : 'Access required';
}

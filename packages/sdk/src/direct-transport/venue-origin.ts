export function originOf(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Error('Invalid venue origin');
  }
  if (
    typeof raw !== 'string' ||
    url.protocol !== 'https:' ||
    (raw !== url.origin && raw !== url.origin + '/')
  )
    throw Error('Invalid venue origin');
  return url.origin;
}

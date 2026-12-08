/**
 * Google Recorder `/clientconfig` endpoint.
 *
 * The Recorder web app fetches this on load. It returns the public
 * `X-Goog-Api-Key` every PlaybackService call needs, plus the API base URLs.
 * With session cookies it also identifies the account (`email`), which makes it
 * a cheap session check that does not need a browser.
 *
 * It answers unauthenticated too (the key ships in the frontend bundle), so it
 * is safe to call on a 403 to pick up a rotated key.
 */

const CLIENTCONFIG_URL = 'https://recorder.google.com/clientconfig';

export interface ClientConfig {
  apiKey: string;
  firstPartyApiUrl?: string;
  fileDownloadUrl?: string;
  /** Present only when the request carried a valid session. */
  email?: string;
}

/** Strip the XSSI guard prefix Google puts in front of JSON endpoints. */
function stripXssi(text: string): string {
  return text.replace(/^\)\]\}'[^\n]*\n?/, '');
}

/**
 * Fetch the Recorder client config.
 *
 * Returns null on network/HTTP/parse failure so callers can fall back to the
 * previously saved key or the built-in public one.
 */
export async function fetchClientConfig(cookies?: string): Promise<ClientConfig | null> {
  const headers: Record<string, string> = {
    Origin: 'https://recorder.google.com',
    Referer: 'https://recorder.google.com/',
  };
  if (cookies) headers.Cookie = cookies;

  try {
    const response = await fetch(CLIENTCONFIG_URL, { headers, redirect: 'follow' });
    if (!response.ok) return null;

    const data = JSON.parse(stripXssi(await response.text())) as Partial<ClientConfig>;
    if (typeof data.apiKey !== 'string' || !data.apiKey) return null;

    return {
      apiKey: data.apiKey,
      firstPartyApiUrl: data.firstPartyApiUrl,
      fileDownloadUrl: data.fileDownloadUrl,
      email: typeof data.email === 'string' ? data.email : undefined,
    };
  } catch {
    return null;
  }
}

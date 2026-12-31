// XinGe API account entry: after signing in, keys are created on the
// dashboard's API Keys page; signed-out users are taken through
// sign-in/registration first. This fixed HTTPS address is the only
// external target the key-help UI may open — never append the user's key
// or any other parameter to it.
export const XINGE_API_KEYS_URL =
  "https://xingeapi.traesite.cn/dashboard.html#keys";

export const XINGE_API_BASE_URL = "https://xingeapi.traesite.cn/v1";

// Show the register/get-key entry only while the connection actually points
// at XinGe API (the preset fills this base URL for chat, image and video).
// Third-party endpoints, local services and no-key setups must not be
// steered to XinGe API registration, so an edited-away URL hides the entry.
export function isXinGeApiConnection(
  url: string | undefined,
  authMode?: string,
): boolean {
  if (authMode === "none" || !url) return false;
  try {
    const parsed = new URL(url.trim());
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "xingeapi.traesite.cn" &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

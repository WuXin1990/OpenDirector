export const officialRepository = "WuXin1990/OpenDirector";
export const releasesUrl = `https://github.com/${officialRepository}/releases`;
export const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const packageSuffixes = {
  mac: "mac-arm64-adhoc.dmg",
  windows: "win-x64-unsigned.exe",
  "windows-arm64": "win-arm64-unsigned.exe",
};
// Folder-form (no-install) Windows package: the zip root IS the app folder
// (心哥导演台.exe plus program files, never a data/ directory), so the
// in-app updater can swap program files in place while data/ beside the
// exe stays untouched. x64 keeps the short name fans already download.
const folderZipNames = {
  windows: version => `心哥导演台-windows-v${version}.zip`,
  "windows-arm64": version => `心哥导演台-windows-arm64-v${version}.zip`,
};

export function compareVersions(a, b) {
  const left = a.split(".");
  const right = b.split(".");
  for (let i = 0; i < 3; i++) {
    if (left[i].length !== right[i].length) return left[i].length - right[i].length;
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

export function stableReleases(entries) {
  return entries.filter(release =>
    release.draft === false && release.prerelease === false && stableTag.test(release.tag_name)
  ).sort((a, b) => compareVersions(b.tag_name.slice(1), a.tag_name.slice(1)));
}

function uploadedAsset(release, name, maxSize = Number.MAX_SAFE_INTEGER) {
  return release.assets.find(item =>
    item.name === name && item.state === "uploaded" &&
    Number.isSafeInteger(item.size) && item.size > 0 && item.size <= maxSize
  );
}

export function installer(release, system) {
  const version = release.tag_name.split("-")[0];
  const name = `XinGeDirector-${version}-${packageSuffixes[system]}`;
  return uploadedAsset(release, name);
}

export function folderZipName(version, system) {
  return folderZipNames[system]?.(version) ?? null;
}

// The auto-update package is only offered when BOTH the folder zip and its
// .sha256 sidecar are present as exact-name uploaded assets; a zip without
// a checksum is never installed automatically (manual download still works
// through the legacy unsigned exe asset).
export function folderPackage(release, system) {
  const zipName = folderZipName(release.tag_name.slice(1), system);
  if (!zipName) return null;
  const zip = uploadedAsset(release, zipName);
  const checksum = uploadedAsset(release, `${zipName}.sha256`, 4096);
  if (!zip || !checksum) return null;
  return { zip, checksum };
}

// Exact official download URL for an asset. GitHub percent-encodes the
// Chinese zip name in browser_download_url, so compare against the encoded
// form; anything else (other repo, query, fragment, http) is rejected.
export function assetUrl(release, asset) {
  return `${releasesUrl}/download/${release.tag_name}/${encodeURIComponent(asset.name)}`;
}

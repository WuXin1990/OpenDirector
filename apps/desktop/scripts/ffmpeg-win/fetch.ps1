param(
    [Parameter(Mandatory)] [string] $Destination,
    [ValidateSet('x64', 'arm64')] [string] $Arch = $(
        if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq [System.Runtime.InteropServices.Architecture]::Arm64) { 'arm64' } else { 'x64' }
    )
)
$ErrorActionPreference = 'Stop'
# BtbN deletes old autobuild tags, so pinned archives 404 over time.
# Use the rolling "latest" release and verify against its checksums file
# (hashes change daily, never hardcode them).
$builds = @{
    x64 = @{ Name = 'ffmpeg-n8.1-latest-win64-gpl-shared-8.1' }
    arm64 = @{ Name = 'ffmpeg-n8.1-latest-winarm64-gpl-shared-8.1' }
}
$selected = $builds[$Arch]
$name = $selected.Name
$base = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest'
$url = "$base/$name.zip"
New-Item -ItemType Directory -Path $Destination | Out-Null
$archive = Join-Path $Destination 'media.zip'
curl.exe --fail --silent --show-error --location --retry 3 $url --output $archive
if ($LASTEXITCODE -ne 0) { throw 'FFmpeg download failed' }
$checksums = Join-Path $Destination 'checksums.sha256'
curl.exe --fail --silent --show-error --location --retry 3 "$base/checksums.sha256" --output $checksums
if ($LASTEXITCODE -ne 0) { throw 'FFmpeg checksums download failed' }
$expected = $null
foreach ($line in Get-Content $checksums) {
    if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$' -and $Matches[2].Trim() -eq "$name.zip") {
        $expected = $Matches[1]
        break
    }
}
if (-not $expected) { throw "FFmpeg checksum entry not found for $name.zip" }
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $expected) {
    throw 'Unexpected FFmpeg archive digest'
}
Expand-Archive -LiteralPath $archive -DestinationPath $Destination
Move-Item (Join-Path $Destination "$name/bin") (Join-Path $Destination 'bin')
Move-Item (Join-Path $Destination "$name/LICENSE.txt") (Join-Path $Destination 'bin/LICENSE.BtbN.txt')

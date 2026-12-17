$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$files = @{
    'manifest.json' = Join-Path $root 'packaging\mcpb\manifest.json'
    'LICENSE' = Join-Path $root 'LICENSE'
    'server/SerialDuo.exe' = Join-Path $root 'src-tauri\target\release\SerialDuo.exe'
}
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
$manifest = Get-Content -Raw -LiteralPath $files['manifest.json'] | ConvertFrom-Json
$binary = Get-Item -LiteralPath $files['server/SerialDuo.exe']
if ($manifest.version -ne $version -or $binary.VersionInfo.FileVersion -ne $version) {
    throw 'MCPB, package and release executable versions must match. Run npm run portable first.'
}

$directory = (New-Item -ItemType Directory -Path (Join-Path $root "build\$version") -Force).FullName
$stage = (New-Item -ItemType Directory -Path $directory -Name ([guid]::NewGuid().ToString())).FullName
try {
    $source = Join-Path $stage 'source'
    $bundle = Join-Path $stage 'serialduo-mcp-win32.mcpb'
    $null = New-Item -ItemType Directory -Path (Join-Path $source 'server') -Force
    foreach ($name in $files.Keys) {
        Copy-Item -LiteralPath $files[$name] -Destination (Join-Path $source $name)
    }
    npx.cmd --yes @anthropic-ai/mcpb@2.1.2 pack $source $bundle
    if ($LASTEXITCODE) { throw 'MCPB pack failed' }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($bundle)
    try {
        if ($archive.Entries.Count -ne $files.Count) { throw 'Unexpected MCPB contents' }
        foreach ($name in $files.Keys) {
            $entry = $archive.GetEntry($name)
            if (!$entry) { throw "MCPB is missing $name" }
            $stream = $entry.Open()
            try { $hash = (Get-FileHash -InputStream $stream).Hash }
            finally { $stream.Dispose() }
            if ($hash -ne (Get-FileHash -LiteralPath $files[$name]).Hash) { throw "MCPB content mismatch: $name" }
        }
    } finally {
        $archive.Dispose()
    }
    $output = Join-Path $directory 'serialduo-mcp-win32.mcpb'
    Move-Item -LiteralPath $bundle -Destination $output -Force
    Get-FileHash -LiteralPath $output
} finally {
    if ((Split-Path -Parent $stage) -eq $directory) {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}

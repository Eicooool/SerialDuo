param([switch]$UpdateMetadata)
. "$PSScriptRoot\headless.ps1"
$binary = Build-SerialDuoHeadless mcp
$files = [ordered]@{
    'manifest.json' = Join-Path $root 'packaging\mcpb\manifest.json'
    'LICENSE' = Join-Path $root 'LICENSE'
    'server/serialduo-mcp.exe' = $binary.FullName
}
$metadata = Get-Content -Raw -LiteralPath $files['manifest.json'] | ConvertFrom-Json
if ($metadata.version -ne $version -or $metadata.server.entry_point -ne 'server/serialduo-mcp.exe') {
    throw 'MCPB version or entry point mismatch'
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$output = Join-Path $directory 'serialduo-mcp-win32.mcpb'
$stage = Join-Path $directory ([guid]::NewGuid().ToString() + '.tmp')
try {
    $zip = [IO.Compression.ZipFile]::Open($stage, 'Create')
    try {
        foreach ($name in $files.Keys) {
            $entry = $zip.CreateEntry($name)
            $entry.LastWriteTime = [DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
            $stream = $entry.Open()
            try {
                $source = [IO.File]::OpenRead($files[$name])
                try { $source.CopyTo($stream) }
                finally { $source.Dispose() }
            } finally { $stream.Dispose() }
        }
    } finally { $zip.Dispose() }
    if ((Get-Item -LiteralPath $stage).Length -gt 4000000) { throw 'MCPB exceeds 4 MB' }
    $archive = [IO.Compression.ZipFile]::OpenRead($stage)
    try {
        if ($archive.Entries.Count -ne $files.Count) { throw 'Unexpected MCPB contents' }
        foreach ($name in $files.Keys) {
            $entry = $archive.GetEntry($name)
            if (!$entry) { throw "MCPB is missing $name" }
            $stream = $entry.Open()
            try { $hash = (Get-FileHash -InputStream $stream).Hash }
            finally { $stream.Dispose() }
            if ($hash -ne (Get-FileHash -LiteralPath $files[$name]).Hash) { throw "MCPB content mismatch for $name" }
        }
    } finally { $archive.Dispose() }
    Move-Item -LiteralPath $stage -Destination $output -Force
    $sha = (Get-FileHash -LiteralPath $output).Hash.ToLowerInvariant()
    $utf8 = [Text.UTF8Encoding]::new($false)
    [IO.File]::WriteAllText((Join-Path $directory 'SHA256SUMS.txt'), "$sha  serialduo-mcp-win32.mcpb" + [char]10, $utf8)
    if ($UpdateMetadata) {
        $server = Join-Path $root 'server.json'
        $json = [IO.File]::ReadAllText($server)
        if (($json | ConvertFrom-Json).version -ne $version) { throw 'Registry version mismatch' }
        [IO.File]::WriteAllText($server, ($json -replace '"fileSha256": "[a-f0-9]*"', ('"fileSha256": "' + $sha + '"')), $utf8)
        if (([IO.File]::ReadAllText($server) | ConvertFrom-Json).packages[0].fileSha256 -ne $sha) {
            throw 'Registered MCPB digest did not update'
        }
    }
    Get-FileHash -LiteralPath $output
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Force }
}

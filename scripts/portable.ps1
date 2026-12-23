param([switch]$Setup, [switch]$Cli, [string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
if ($Setup -and $Cli) { throw 'Choose either -Setup or -Cli.' }
. "$PSScriptRoot\headless.ps1"
Push-Location $root
try {
    $console = Build-SerialDuoHeadless cli
    $extra = @()
    if ($Cli) {
        $name = 'serialduo-cli'
        $arch = 'x64'
        $binary = $console
    } else {
        $name = 'SerialDuo'
        $arch = & node -p process.arch
        if ($arch -ne 'x64' -or (Get-Content -Raw package.json | ConvertFrom-Json).version -ne $version) {
            throw 'Desktop requires Windows x64 and matching package and Rust versions'
        }
        $extra = @($console, (Build-SerialDuoHeadless mcp))
        npm.cmd run build
        if ($LASTEXITCODE) { throw 'Front-end build failed' }
        cargo build --locked --manifest-path src-tauri/Cargo.toml --release --features custom-protocol
        if ($LASTEXITCODE) { throw 'Rust build failed' }
        $binary = Get-Item -LiteralPath 'src-tauri\target\release\SerialDuo.exe'
        if ($version -ne $binary.VersionInfo.FileVersion) { throw 'Package version mismatch' }
    }
    if ($Setup) {
        $overlay = Join-Path $directory 'nsis-resources.json'
        $resources = @{'../LICENSE' = 'LICENSE'}
        foreach ($file in $extra) { $resources["../build/$version/$($file.Name)"] = $file.Name }
        @{bundle=@{resources=$resources}} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $overlay -Encoding ASCII
        npm.cmd run tauri -- bundle --bundles nsis --no-binary-patching --config $overlay
        if ($LASTEXITCODE) { throw 'NSIS build failed' }
        # An explicit output directory requests a portable ZIP of the same build as well.
        if (-not $OutputDirectory) { return }
    }

    if (-not $OutputDirectory) { $OutputDirectory = Join-Path $root 'portable' }
    $folder = Join-Path $OutputDirectory $name
    $null = New-Item -ItemType Directory -Force -Path $folder
    $zip = Join-Path $OutputDirectory "$name-$version-windows-$arch.zip"
    # The working copy may contain private settings, commands and logs.
    Copy-Item -LiteralPath $binary.FullName -Destination (Join-Path $folder "$name.exe") -Force
    Copy-Item -LiteralPath 'LICENSE' -Destination $folder -Force
    # Keep both languages in one offline guide without shipping the demo GIFs.
    $english = [IO.File]::ReadAllText((Join-Path $root 'README.md'))
    $chinese = [IO.File]::ReadAllText((Join-Path $root 'README.zh-CN.md'))
    $chinese = $chinese -replace '^# SerialDuo', '# SerialDuo (zh-CN)'
    $readme = $english.TrimEnd() + "`n`n---`n`n" + $chinese
    $readme = $readme.Replace('(README.zh-CN.md)', '(#serialduo-zh-cn)').Replace('(README.md)', '(#serialduo)')
    $readme = $readme -replace '(?m)^!\[.*\]\(docs/serialduo-demo(-en)?\.gif\)\r?\n\r?\n', ''
    [IO.File]::WriteAllText((Join-Path $folder 'README.md'), $readme)
    $files = "$name.exe", 'README.md', 'LICENSE' | ForEach-Object { Join-Path $folder $_ }
    foreach ($file in $extra) {
        Copy-Item -LiteralPath $file.FullName -Destination $folder -Force
        $files += Join-Path $folder $file.Name
    }
    Compress-Archive -LiteralPath $files -DestinationPath $zip -Force
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        $expected = $files | ForEach-Object { Split-Path -Leaf $_ }
        if (Compare-Object $expected $archive.Entries.FullName) { throw 'Unexpected ZIP contents' }
    } finally { $archive.Dispose() }
    Write-Output $zip
} finally {
    Pop-Location
}

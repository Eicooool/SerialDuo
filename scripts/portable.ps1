param([switch]$Setup)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    $tools = Join-Path $root 'build\toolchain'
    if (!(Get-Command cargo -ErrorAction SilentlyContinue) -and (Test-Path "$tools\cargo\bin\cargo.exe")) {
        $env:CARGO_HOME = "$tools\cargo"
        $env:RUSTUP_HOME = "$tools\rustup"
        $env:PATH = "$env:CARGO_HOME\bin;$env:PATH"
    }
    npm.cmd run build
    if ($LASTEXITCODE) { throw 'Front-end build failed' }
    cargo build --locked --manifest-path src-tauri/Cargo.toml --release --features custom-protocol
    if ($LASTEXITCODE) { throw 'Rust build failed' }

    $binary = Get-Item -LiteralPath 'src-tauri\target\release\SerialDuo.exe'
    $version = (Get-Content -Raw package.json | ConvertFrom-Json).version
    if ($version -ne $binary.VersionInfo.FileVersion) { throw 'Package version mismatch' }
    if ($Setup) {
        npm.cmd run tauri -- bundle --bundles nsis --no-binary-patching
        if ($LASTEXITCODE) { throw 'NSIS build failed' }
        return
    }

    $folder = Join-Path $root 'portable\SerialDuo'
    $null = New-Item -ItemType Directory -Force -Path $folder
    $zip = Join-Path $root "portable\SerialDuo-$version-windows-$(& node -p process.arch).zip"
    # The working copy may contain private settings, commands and logs.
    Copy-Item -LiteralPath $binary.FullName, 'LICENSE' -Destination $folder -Force
    # Keep both languages in one offline guide without shipping the demo GIFs.
    $english = [IO.File]::ReadAllText((Join-Path $root 'README.md'))
    $chinese = [IO.File]::ReadAllText((Join-Path $root 'README.zh-CN.md'))
    $chinese = $chinese -replace '^# SerialDuo', '# SerialDuo (zh-CN)'
    $readme = $english.TrimEnd() + "`n`n---`n`n" + $chinese
    $readme = $readme.Replace('(README.zh-CN.md)', '(#serialduo-zh-cn)').Replace('(README.md)', '(#serialduo)')
    $readme = $readme -replace '(?m)^!\[.*\]\(docs/serialduo-demo(-en)?\.gif\)\r?\n\r?\n', ''
    [IO.File]::WriteAllText((Join-Path $folder 'README.md'), $readme)
    $files = 'SerialDuo.exe', 'README.md', 'LICENSE' | ForEach-Object { Join-Path $folder $_ }
    Compress-Archive -LiteralPath $files -DestinationPath $zip -Force
    Write-Output $zip
} finally {
    Pop-Location
}

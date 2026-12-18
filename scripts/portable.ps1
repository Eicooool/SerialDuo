param([switch]$Setup, [switch]$Cli)

$ErrorActionPreference = 'Stop'
if ($Setup -and $Cli) { throw 'Choose either -Setup or -Cli.' }
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    $tools = Join-Path $root 'build\toolchain'
    if (!(Get-Command cargo -ErrorAction SilentlyContinue) -and (Test-Path "$tools\cargo\bin\cargo.exe")) {
        $env:CARGO_HOME = "$tools\cargo"
        $env:RUSTUP_HOME = "$tools\rustup"
        $env:PATH = "$env:CARGO_HOME\bin;$env:PATH"
    }
    $version = (Get-Content -Raw package.json | ConvertFrom-Json).version
    if ($Cli) {
        # Keep the console build separate from the desktop binary used by NSIS and MCPB.
        $name = 'serialduo-cli'
        $arch = 'x64'
        cargo build --locked --manifest-path src-tauri/Cargo.toml --release --no-default-features --target x86_64-pc-windows-msvc
        if ($LASTEXITCODE) { throw 'CLI build failed' }
        $binary = Get-Item -LiteralPath 'src-tauri\target\x86_64-pc-windows-msvc\release\SerialDuo.exe'
        if ((& $binary.FullName --version) -ne "SerialDuo $version" -or $LASTEXITCODE) { throw 'CLI version mismatch' }
    } else {
        $name = 'SerialDuo'
        $arch = & node -p process.arch
        npm.cmd run build
        if ($LASTEXITCODE) { throw 'Front-end build failed' }
        cargo build --locked --manifest-path src-tauri/Cargo.toml --release --features custom-protocol
        if ($LASTEXITCODE) { throw 'Rust build failed' }
        $binary = Get-Item -LiteralPath 'src-tauri\target\release\SerialDuo.exe'
        if ($version -ne $binary.VersionInfo.FileVersion) { throw 'Package version mismatch' }
    }
    if ($Setup) {
        npm.cmd run tauri -- bundle --bundles nsis --no-binary-patching
        if ($LASTEXITCODE) { throw 'NSIS build failed' }
        return
    }

    $folder = Join-Path $root "portable\$name"
    $null = New-Item -ItemType Directory -Force -Path $folder
    $zip = Join-Path $root "portable\$name-$version-windows-$arch.zip"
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
    Compress-Archive -LiteralPath $files -DestinationPath $zip -Force
    Write-Output $zip
} finally {
    Pop-Location
}

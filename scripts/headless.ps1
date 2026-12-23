$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$tools = Join-Path $root 'build\toolchain'
if (!(Get-Command cargo -ErrorAction SilentlyContinue) -and (Test-Path "$tools\cargo\bin\cargo.exe")) {
    $env:CARGO_HOME = "$tools\cargo"
    $env:RUSTUP_HOME = "$tools\rustup"
    $env:PATH = "$env:CARGO_HOME\bin;$env:PATH"
}
$manifest = Join-Path $root 'src-tauri\Cargo.toml'
$version = (Select-String -LiteralPath $manifest -Pattern '^version = "(.+)"').Matches[0].Groups[1].Value
$directory = Join-Path $root "build\$version"

function Build-SerialDuoHeadless([ValidateSet('cli', 'mcp')][string]$Kind) {
    $features = @()
    if ($Kind -eq 'mcp') { $features = @('--features','headless-gui-subsystem') }
    $target = 'x86_64-pc-windows-msvc'
    # Optimize only the headless binaries for size. The desktop keeps its release profile.
    cargo rustc --locked --release --config profile.release.lto=true --manifest-path $manifest --target $target --no-default-features @features -- -Copt-level=z -Cllvm-args=-inline-threshold=5 | Out-Host
    if ($LASTEXITCODE) { throw "Build failed for $Kind" }
    $exe = Get-Item -LiteralPath "$root\src-tauri\target\$target\release\SerialDuo.exe"
    if ($exe.Length -gt 4000000) { throw "$Kind binary exceeds 4 MB ($($exe.Length) bytes)" }
    $pe = [IO.File]::ReadAllBytes($exe.FullName)
    $subsystem = [BitConverter]::ToUInt16($pe, [BitConverter]::ToInt32($pe, 60) + 92)
    if (($Kind -eq 'cli' -and $subsystem -ne 3) -or ($Kind -eq 'mcp' -and $subsystem -ne 2)) {
        throw "Wrong Windows subsystem for $Kind"
    }
    $null = New-Item -Path $directory -ItemType Directory -Force
    $dest = Join-Path $directory "serialduo-$Kind.exe"
    Copy-Item -LiteralPath $exe.FullName -Destination $dest -Force
    if ($Kind -eq 'cli' -and ((& $dest --version) -ne "SerialDuo $version" -or $LASTEXITCODE)) {
        throw 'CLI version mismatch'
    }
    Get-Item -LiteralPath $dest
}

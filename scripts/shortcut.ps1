$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$target = (Get-Item -LiteralPath (Join-Path $root 'portable\SerialDuo\SerialDuo.exe')).FullName
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in 'Programs', 'Desktop') {
    $path = Join-Path ([Environment]::GetFolderPath($folder)) 'SerialDuo.lnk'
    $link = $shell.CreateShortcut($path)
    if ((Test-Path -LiteralPath $path) -and $link.TargetPath -ne $target) {
        throw "Unrelated shortcut exists: $path"
    }
    $link.TargetPath = $target
    $link.Arguments = ''
    $link.WorkingDirectory = Split-Path -Parent $target
    $link.IconLocation = "$target,0"
    $link.Description = 'SerialDuo | WindTerm + Codex'
    $link.Save()
}

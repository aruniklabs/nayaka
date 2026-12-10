# Pasang OpenCode CLI untuk Nayaka di Windows, tanpa hak administrator.
#
# Yang dilakukan skrip ini:
#   1. Mengunduh zip resmi OpenCode dari GitHub (github.com/anomalyco/opencode).
#   2. Memeriksa keaslian file dengan SHA-256 (angka yang sama dengan di ACP Registry).
#   3. Memasang opencode.exe ke folder:  %LOCALAPPDATA%\opencode\bin
#      (contoh: C:\Users\NAMA\AppData\Local\opencode\bin\opencode.exe)
#   4. Menambahkan folder itu ke PATH milik akunmu, supaya perintah "opencode" bisa dipakai di terminal.
#
# Cara menjalankan (di PowerShell):
#   powershell -ExecutionPolicy Bypass -File "E:\Proyek\multi-agent-os\scripts\pasang-opencode.ps1"

$ErrorActionPreference = 'Stop'

$Version = '2.4.6'
$Hashes = @{
  'x64'   = 'a7419f73dc9c4ec0f12ab13573d13d425346a9ea04dcb6abadda99d9eaf2bfad'
  'arm64' = '86ecb13d6faadbec300cba92eb5c72ca1dceccadbda58112252dfadb2a35fcca'
}

$Arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$Url  = "https://github.com/anomalyco/opencode/releases/download/v$Version/opencode-windows-$Arch.zip"
$Dest = Join-Path $env:LOCALAPPDATA 'opencode\bin'
$Zip  = Join-Path $env:TEMP "opencode-$Version-$Arch.zip"
$Tmp  = Join-Path $env:TEMP "opencode-$Version-$Arch"

Write-Host ""
Write-Host "Memasang OpenCode $Version ($Arch)" -ForegroundColor Cyan
Write-Host "Folder tujuan: $Dest"
Write-Host ""

Write-Host "[1/4] Mengunduh (sekitar 135 MB, tunggu sebentar)..."
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'   # mempercepat unduhan di PowerShell 5
Invoke-WebRequest -Uri $Url -OutFile $Zip -UseBasicParsing

Write-Host "[2/4] Memeriksa keaslian file (SHA-256)..."
$Actual = (Get-FileHash -Algorithm SHA256 -Path $Zip).Hash.ToLower()
if ($Actual -ne $Hashes[$Arch]) {
  Remove-Item $Zip -Force -ErrorAction SilentlyContinue
  throw "Kode SHA-256 tidak cocok. File unduhan tidak dipakai dan sudah dihapus. Coba jalankan ulang skrip ini."
}

Write-Host "[3/4] Memasang opencode.exe..."
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
if (Test-Path $Tmp) { Remove-Item $Tmp -Recurse -Force }
Expand-Archive -Path $Zip -DestinationPath $Tmp -Force
$Exe = Get-ChildItem -Path $Tmp -Recurse -Filter 'opencode.exe' | Select-Object -First 1
if (-not $Exe) { throw "opencode.exe tidak ditemukan di dalam zip." }
Copy-Item -Path $Exe.FullName -Destination (Join-Path $Dest 'opencode.exe') -Force
Remove-Item $Zip -Force
Remove-Item $Tmp -Recurse -Force

Write-Host "[4/4] Menambahkan folder ke PATH akunmu..."
$Key = 'HKCU:\Environment'
$Raw = (Get-Item $Key).GetValue('Path', '', 'DoNotExpandEnvironmentNames')
$Parts = @($Raw -split ';' | Where-Object { $_ -ne '' })
if ($Parts -notcontains $Dest) {
  $New = (@($Parts) + $Dest) -join ';'
  Set-ItemProperty -Path $Key -Name 'Path' -Value $New -Type ExpandString
  # Memberi tahu Windows bahwa PATH berubah, supaya jendela terminal baru langsung memakainya.
  [Environment]::SetEnvironmentVariable('NAYAKA_REFRESH', '1', 'User')
  [Environment]::SetEnvironmentVariable('NAYAKA_REFRESH', $null, 'User')
  Write-Host "      Folder ditambahkan ke PATH."
} else {
  Write-Host "      Folder sudah ada di PATH."
}
$env:Path = "$env:Path;$Dest"

Write-Host ""
Write-Host "Versi yang terpasang:" -ForegroundColor Cyan
& (Join-Path $Dest 'opencode.exe') --version

Write-Host ""
Write-Host "Selesai." -ForegroundColor Green
Write-Host "Langkah berikutnya:"
Write-Host "  1. Tutup jendela PowerShell ini, lalu buka PowerShell baru."
Write-Host "  2. Jalankan:  opencode auth login   (pilih penyedia model, lalu login)"
Write-Host "  3. Buka Nayaka:  cd E:\Proyek\multi-agent-os  lalu  npm start"
Write-Host ""

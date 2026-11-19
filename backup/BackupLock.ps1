<#
  The lock on the nightly backup (the owner, 2026-11-19, the security check: "Lock, keep in OneDrive"). Every database zip and every
  uploaded file the nightly copy brings down is locked here, on this PC, before it goes into the backup folder (OneDrive), so the copy
  in OneDrive can't be read without the unlock key.

  The unlock key: 32 random bytes, made once on this PC and kept in lock-key.txt next to the nightly script, locked to this Windows login
  (like the backup key). Keep a recovery copy of it somewhere safe (paper, a password manager): run
      powershell -ExecutionPolicy Bypass -File .\backup\Set-Up-Nightly-Backup.ps1 -ShowLockKey
  Without this PC's login AND without the recovery copy, the locked backups can't be opened by anyone.

  A locked file (.locked): "BCLOCK1" + newline, a 16-byte IV, the file encrypted with AES-256-CBC, then an HMAC-SHA256 of everything before
  it (encrypt-then-MAC; the two keys are made from the unlock key). Unlock-Backup.ps1 and azure\restore.ps1 open them.
  Dot-source this file:  . (Join-Path $PSScriptRoot 'BackupLock.ps1')
#>

$script:LockHeader = [Text.Encoding]::ASCII.GetBytes("BCLOCK1`n")

function Get-LockKeyFile([string]$AppDir) { Join-Path $AppDir 'lock-key.txt' }

<# The unlock key kept on this PC (made the first time with -Create). Returns @{ Key = byte[32]; New = $true/$false } or $null. #>
function Get-LockKey([string]$AppDir, [switch]$Create) {
  $f = Get-LockKeyFile $AppDir
  if (Test-Path $f) {
    $sec = (Get-Content $f -Raw).Trim() | ConvertTo-SecureString
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { $text = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
    return @{ Key = (ConvertFrom-LockText $text); New = $false }
  }
  if (-not $Create) { return $null }
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  New-Item -ItemType Directory -Force $AppDir | Out-Null
  ConvertTo-SecureString (ConvertTo-LockText $bytes) -AsPlainText -Force | ConvertFrom-SecureString | Set-Content $f
  return @{ Key = $bytes; New = $true }
}

<# the key as text people can write down (base64url, 43 characters) and back #>
function ConvertTo-LockText([byte[]]$Key) { [Convert]::ToBase64String($Key).TrimEnd('=').Replace('+', '-').Replace('/', '_') }
function ConvertFrom-LockText([string]$Text) {
  $t = ($Text -replace '\s', '').Replace('-', '+').Replace('_', '/')
  while ($t.Length % 4) { $t += '=' }
  $k = [Convert]::FromBase64String($t)
  if ($k.Length -ne 32) { throw 'That is not a backup unlock key (it should be 43 letters, numbers, - and _)' }
  return ,$k
}

function Get-LockSubKeys([byte[]]$Key) {
  $h = New-Object Security.Cryptography.HMACSHA256 (,$Key)
  try { return @{ Enc = $h.ComputeHash([Text.Encoding]::ASCII.GetBytes('bobcat-backup-enc')); Mac = $h.ComputeHash([Text.Encoding]::ASCII.GetBytes('bobcat-backup-mac')) } }
  finally { $h.Dispose() }
}

<# the size a file of $Size bytes has once locked (header + IV + padded body + HMAC) #>
function Get-LockedSize([int64]$Size) { return [int64]($Size - ($Size % 16) + 16 + 8 + 16 + 32) }

<# lock $Source into $Dest (written to $Dest.partial first) #>
function Lock-BackupFile([string]$Source, [string]$Dest, [byte[]]$Key) {
  $k = Get-LockSubKeys $Key
  $aes = [Security.Cryptography.Aes]::Create(); $aes.Mode = 'CBC'; $aes.Padding = 'PKCS7'; $aes.Key = $k.Enc; $aes.GenerateIV()
  $mac = New-Object Security.Cryptography.HMACSHA256 (,$k.Mac)
  $tmp = $Dest + '.partial'
  New-Item -ItemType Directory -Force (Split-Path $Dest) | Out-Null
  $in = [IO.File]::OpenRead($Source); $out = [IO.File]::Create($tmp)
  try {
    $hs = New-Object Security.Cryptography.CryptoStream($out, $mac, [Security.Cryptography.CryptoStreamMode]::Write, $true)
    $hs.Write($script:LockHeader, 0, $script:LockHeader.Length); $hs.Write($aes.IV, 0, 16)
    $es = New-Object Security.Cryptography.CryptoStream($hs, $aes.CreateEncryptor(), [Security.Cryptography.CryptoStreamMode]::Write, $true)
    $in.CopyTo($es, 1MB)
    $es.FlushFinalBlock(); $es.Dispose()
    if (-not $hs.HasFlushedFinalBlock) { $hs.FlushFinalBlock() }; $hs.Dispose()  # (the inner stream's final block usually finishes this one too)
    $out.Write($mac.Hash, 0, 32)
  } finally { $in.Dispose(); $out.Dispose(); $mac.Dispose(); $aes.Dispose() }
  Move-Item -LiteralPath $tmp $Dest -Force
}

<# unlock $Source into $Dest: checks it wasn't changed or locked with another key first #>
function Unlock-BackupFile([string]$Source, [string]$Dest, [byte[]]$Key) {
  $k = Get-LockSubKeys $Key
  $in = [IO.File]::OpenRead($Source)
  try {
    $len = $in.Length
    if ($len -lt 72) { throw "$Source isn't a locked backup file (too short)" }
    $head = New-Object byte[] 8; [void]$in.Read($head, 0, 8)
    if ([Convert]::ToBase64String($head) -ne [Convert]::ToBase64String($script:LockHeader)) { throw "$Source isn't a locked backup file" }
    # the HMAC over everything but its own last 32 bytes
    $mac = New-Object Security.Cryptography.HMACSHA256 (,$k.Mac)
    $in.Position = 0; $left = $len - 32; $buf = New-Object byte[] 1MB
    while ($left -gt 0) { $n = $in.Read($buf, 0, [int][Math]::Min($buf.Length, $left)); if ($n -le 0) { throw 'Read error' }; [void]$mac.TransformBlock($buf, 0, $n, $null, 0); $left -= $n }
    [void]$mac.TransformFinalBlock((New-Object byte[] 0), 0, 0)
    $want = New-Object byte[] 32; [void]$in.Read($want, 0, 32)
    $diff = 0; for ($i = 0; $i -lt 32; $i++) { $diff = $diff -bor ($want[$i] -bxor $mac.Hash[$i]) }
    $mac.Dispose()
    if ($diff) { throw "$Source can't be unlocked with this key (a different key, or the file was changed or cut short)" }
    $iv = New-Object byte[] 16; $in.Position = 8; [void]$in.Read($iv, 0, 16)
    $aes = [Security.Cryptography.Aes]::Create(); $aes.Mode = 'CBC'; $aes.Padding = 'PKCS7'; $aes.Key = $k.Enc; $aes.IV = $iv
    $tmp = $Dest + '.partial'
    New-Item -ItemType Directory -Force (Split-Path $Dest) | Out-Null
    $out = [IO.File]::Create($tmp)
    try {
      $ds = New-Object Security.Cryptography.CryptoStream($out, $aes.CreateDecryptor(), [Security.Cryptography.CryptoStreamMode]::Write, $true)
      $left = $len - 24 - 32
      while ($left -gt 0) { $n = $in.Read($buf, 0, [int][Math]::Min($buf.Length, $left)); if ($n -le 0) { throw 'Read error' }; $ds.Write($buf, 0, $n); $left -= $n }
      $ds.FlushFinalBlock(); $ds.Dispose()
    } finally { $out.Dispose(); $aes.Dispose() }
    Move-Item -LiteralPath $tmp $Dest -Force
  } finally { $in.Dispose() }
}

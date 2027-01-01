$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$archive = 'siddhi-linux-x64.tar.gz'
$expected = ((Get-Content "$archive.sha256" -TotalCount 1) -split '\s+')[0]
if ((Get-FileHash -Algorithm SHA256 $archive).Hash -ne $expected) { throw 'SHA-256 mismatch' }
docker compose build
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
$handle = Read-Host 'Account'
$secret = Read-Host 'Password (10-256 characters)' -AsSecureString
$prior = $OutputEncoding
try {
    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $credential = [PSCredential]::new($handle, $secret)
    @{ handle = $handle; password = $credential.GetNetworkCredential().Password } |
        ConvertTo-Json -Compress | docker compose run --rm -T siddhi ./initialize
    if ($LASTEXITCODE -ne 0) { throw 'Owner setup failed' }
} finally {
    $OutputEncoding = $prior
    $secret.Dispose()
    Remove-Variable credential -ErrorAction SilentlyContinue
}
docker compose up -d
if ($LASTEXITCODE -ne 0) { throw 'Startup failed' }

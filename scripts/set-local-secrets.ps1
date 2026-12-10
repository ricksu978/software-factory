# Changes the parameters the local AppHost declares (aspire-apphost/apphost.mts) in that checkout's Aspire user
# secrets. A missing parameter needs no script, because the Aspire dashboard asks for it on `aspire run` (issue #207).
# Aspire keys user secrets by checkout path, so each checkout or worktree has its own.
# Usage: pwsh scripts/set-local-secrets.ps1 [-AppHost <checkout path>]
# Secret values are typed hidden. Enter alone keeps the current value.
# Values go straight into secrets.json, never onto a command line, where other processes could read them.
# A secrets path inside the checkout is refused before anything is asked or written.
param([string]$AppHost = (Split-Path $PSScriptRoot -Parent))
$ErrorActionPreference = 'Stop'

$src = Get-Content (Join-Path $AppHost 'aspire-apphost/apphost.mts') -Raw
# Secrets are the ones declared through apphost.mts's secret() helper. @() keeps a single match a list.
$secret = @([regex]::Matches($src, "secret\('([\w-]+)'\)") | ForEach-Object { $_.Groups[1].Value })
$plain = @([regex]::Matches($src, "addParameter\('([\w-]+)'") | ForEach-Object { $_.Groups[1].Value })
if (-not ($secret + $plain)) { throw "no parameters found in $AppHost/aspire-apphost/apphost.mts" }

$out = aspire secret path --apphost $AppHost --non-interactive --nologo
if ($LASTEXITCODE) { throw "aspire secret path failed for $AppHost" }
$answer = "$($out | Select-Object -Last 1)".Trim()
if (-not [IO.Path]::IsPathRooted($answer)) { throw "aspire secret path gave '$answer', not an absolute path" }

# Refuse any path inside the checkout, so a changed CLI output can't send the tokens into the working tree.
$root = (Resolve-Path -LiteralPath $AppHost).ProviderPath.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
function Test-InCheckout([string]$path) {
  ([IO.Path]::GetFullPath($path) + [IO.Path]::DirectorySeparatorChar).StartsWith($root, [StringComparison]::OrdinalIgnoreCase)
}
if (Test-InCheckout $answer) { throw "aspire secret path gave '$answer', which is inside the checkout $AppHost" }

# Earlier Aspire CLIs answer with the user secrets file itself. CLI 17 answers
# <profile>/.aspire/secrets/aspire-<hash>/Development.json, but the AppHost still reads its parameters from the .NET
# user secrets file of that same aspire-<hash> id, so that file is the one changed, and nothing goes to the CLI's path.
if ((Split-Path $answer -Leaf) -eq 'secrets.json') {
  $file = $answer
} elseif ($answer -match '[\\/]\.aspire[\\/]secrets[\\/](aspire-[0-9A-Za-z]+)[\\/][^\\/]+\.json$') {
  # Where .NET keeps user secrets: %APPDATA%\Microsoft\UserSecrets on Windows, ~/.microsoft/usersecrets elsewhere.
  if ($env:APPDATA) { $base = [IO.Path]::Combine($env:APPDATA, 'Microsoft', 'UserSecrets') }
  else { $base = [IO.Path]::Combine($HOME, '.microsoft', 'usersecrets') }
  $file = [IO.Path]::Combine($base, $Matches[1], 'secrets.json')
} else {
  throw "aspire secret path gave '$answer', neither a secrets.json path nor CLI 17's .aspire/secrets/aspire-<hash>/<name>.json"
}
if (Test-InCheckout $file) { throw "the secrets file '$file' is inside the checkout $AppHost" }
$store = if (Test-Path $file) { Get-Content $file -Raw | ConvertFrom-Json -AsHashtable } else { @{} }
if (-not $store) { $store = @{} }

"Secrets file: $file"
$changed = $false
foreach ($name in $secret + $plain) {
  $key = "Parameters:$name"
  $state = if ($store.ContainsKey($key)) { 'set' } else { 'missing' }
  if ($secret -contains $name) {
    # NetworkCredential, because ConvertFrom-SecureString throws on the empty input that Enter gives.
    $value = [Net.NetworkCredential]::new('', (Read-Host "$name ($state), hidden" -AsSecureString)).Password
  } else {
    $value = Read-Host "$name ($state)"
  }
  if ($value) { $store[$key] = $value; $changed = $true; "  saved" } else { "  kept" }
}

# Written only when a value changed, so a run that asks nothing never rewrites the live token file.
if ($changed) {
  New-Item -ItemType Directory -Force (Split-Path $file) | Out-Null
  # -Depth 100, because the default depth of 2 flattens other tools' nested entries to a type name.
  $store | ConvertTo-Json -Depth 100 | Set-Content $file -Encoding utf8NoBOM
}

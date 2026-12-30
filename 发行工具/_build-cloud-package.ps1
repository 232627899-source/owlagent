# Thin desktop-folder entry point for the repository cloud packer.
param(
  [string]$Repo = (Split-Path -Parent $PSScriptRoot),
  [string]$SourcePackage = '',
  [string]$Out = '',
  [string]$Name = 'OwlAgent-cloud-server'
)
$source = Join-Path $Repo 'scripts\build-cloud-package.ps1'
if(-not (Test-Path -LiteralPath $source)){ throw "Repository cloud packer not found: $source" }
& $source -Repo $Repo -SourcePackage $SourcePackage -Out $Out -Name $Name
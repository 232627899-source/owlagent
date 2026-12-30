param([Parameter(Mandatory=$true)][string]$Output,[switch]$SelfTest)
$ErrorActionPreference='Stop'
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if(!(Test-Path -LiteralPath $csc)) { $csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
$flags=@('/target:winexe')
if ($SelfTest) { $flags=@('/target:exe','/define:SELFTEST') }
& $csc /nologo /optimize+ /platform:anycpu /codepage:65001 @flags "/win32manifest:$PSScriptRoot\ui.manifest" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll "/out:$Output" "$PSScriptRoot\OptionalInstaller.cs"
if($LASTEXITCODE -ne 0){ throw 'Optional installer build failed' }


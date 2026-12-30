# OwlAgent · 升级包文件清单（打包脚本 _build-upgrade-package.ps1 与升级验证 _verify-upgrade.ps1 共用这一份·唯一真源）
# 2026-09-16 升级器三道保险之一：造升级包时把 payload 里每个文件的大小、几个关键文件的指纹、这一版的版本记下来，
#   写进升级包根目录的 payload-manifest.txt（不进 payload，所以不会被装进用户的安装目录）。
#   一键升级在「停旧版、动任何文件」之前逐个核对——解压没完、被杀毒软件删了文件、下载截断，都在动手前拦下。
# 格式（UTF-8 带 BOM、CRLF，逐行一条，路径一律正斜杠、相对 payload 根，路径与值之间用 TAB 分隔——路径里可能有空格）：
#   # 注释行
#   format=owlagent-upgrade-manifest-v1 / builtAt=<打包时刻 ISO> / commit=<仓库短 sha> / commitTime=<提交时刻 ISO> / files=<数> / bytes=<总字节>
#   sha256=<HEX><TAB><相对路径>        关键文件的指纹
#   size=<字节><TAB><相对路径>          每个文件的大小
function Write-UpgradeManifest {
  param(
    [Parameter(Mandatory=$true)][string]$PayloadDir,
    [Parameter(Mandatory=$true)][string]$OutFile,
    [string]$Repo = '',
    [string[]]$Critical = @()
  )
  $root = (Resolve-Path -LiteralPath $PayloadDir).Path.TrimEnd('\')
  $files = @(Get-ChildItem -LiteralPath $root -Recurse -File -Force | Sort-Object FullName)
  $commit = ''; $commitTime = ''
  if($Repo -and (Test-Path -LiteralPath (Join-Path $Repo '.git'))){
    # 新建的开发工作区可以没有提交。用同一条记录读取两个值，避免升级清单混入不同提交的信息。
    try {
      $revision = & git -C $Repo log -1 '--format=%h %cI' 2>$null
      if($LASTEXITCODE -eq 0 -and $revision -match '^([0-9a-f]+) (\S+)$'){
        $commit = $Matches[1]
        $commitTime = $Matches[2]
      }
    } catch {
      # Git 不可用时，保持与无 .git 的源码包相同的空字符串。
    }
  }
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add('# OwlAgent upgrade payload manifest - the one-click upgrader checks the payload against this before touching the install')
  $lines.Add('format=owlagent-upgrade-manifest-v1')
  $lines.Add('builtAt=' + (Get-Date).ToString('o'))
  $lines.Add('commit=' + $commit.Trim())
  $lines.Add('commitTime=' + $commitTime.Trim())
  $total = [int64]0
  foreach($f in $files){ $total += $f.Length }
  $lines.Add('files=' + $files.Count)
  $lines.Add('bytes=' + $total)
  foreach($c in $Critical){
    if(-not $c){ continue }
    $p = Join-Path $root $c
    if(Test-Path -LiteralPath $p -PathType Leaf){
      $lines.Add('sha256=' + (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash + "`t" + $c.Replace('\', '/'))
    }
  }
  foreach($f in $files){
    $lines.Add('size=' + $f.Length + "`t" + $f.FullName.Substring($root.Length + 1).Replace('\', '/'))
  }
  [IO.File]::WriteAllText($OutFile, (($lines -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding $true))
  return [pscustomobject]@{ Files = $files.Count; Bytes = $total; Commit = $commit.Trim(); CommitTime = $commitTime.Trim() }
}

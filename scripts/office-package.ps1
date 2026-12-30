# 仅在生成发布目录时过滤无头转换用不到的 MSI、独立界面语言和图标包。
# 返回 robocopy 完整路径，不能把 fr、de 等短名用作全局排除规则。
function Get-OfficeCopyExclusions([string]$OfficeRoot) {
  $resources = Join-Path $OfficeRoot 'program\resource'
  $themes = Join-Path $OfficeRoot 'share\config'
  $omitDirs = @(Get-ChildItem -LiteralPath $resources -Directory | Where-Object {
    $_.Name -notmatch '^(common|en([_-].+)?|zh([_-].+)?)$' -and
    (Test-Path -LiteralPath (Join-Path $_.FullName 'LC_MESSAGES'))
  })
  foreach ($name in @('help','readmes','share\extensions\wiki-publisher','share\extensions\nlpsolver')) {
    $folder = Join-Path $OfficeRoot $name
    if (Test-Path -LiteralPath $folder -PathType Container) { $omitDirs += Get-Item -LiteralPath $folder }
  }
  $extensions = Join-Path $OfficeRoot 'share\extensions'
  if (Test-Path -LiteralPath $extensions) {
    $omitDirs += @(Get-ChildItem -LiteralPath $extensions -Directory -Filter 'dict-*')
  }
  $omitFiles = @(Get-ChildItem -LiteralPath $OfficeRoot -File -Filter '*.msi')
  $omitFiles += @(Get-ChildItem -LiteralPath $themes -File -Filter 'images_*.zip' |
    Where-Object { $_.Name -ne 'images_colibre.zip' })
  if ($omitDirs.Count) { '/XD'; $omitDirs.FullName }
  if ($omitFiles.Count) { '/XF'; $omitFiles.FullName }
}

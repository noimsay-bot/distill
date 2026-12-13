# 'DISTILL 사용설명서.pptx' → 'DISTILL 사용설명서.pdf'(D-161). PowerPoint가 있는 PC에서 실행한다. 설명서를 고치면 다시 실행한다.
#   powershell -ExecutionPolicy Bypass -File tools/make_manual.ps1
# 설치 파일은 공개되므로 작성자 같은 문서 정보는 빼고 만든다. PPT는 바꾸지 않는다(사본으로 작업).
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
$src = Join-Path $repo 'DISTILL 사용설명서.pptx'
$out = Join-Path $repo 'DISTILL 사용설명서.pdf'
$tmp = Join-Path ([IO.Path]::GetTempPath()) "distill-manual-$PID"
New-Item -ItemType Directory -Force $tmp | Out-Null
$had = [bool](Get-Process POWERPNT -ErrorAction SilentlyContinue)
$pp = New-Object -ComObject PowerPoint.Application
try {
  Copy-Item -LiteralPath $src "$tmp\m.pptx"
  $p = $pp.Presentations.Open("$tmp\m.pptx", 0, 0, 0)
  $p.RemoveDocumentInformation(8) # ppRDIDocumentProperties
  $title = [System.__ComObject].InvokeMember('Item', 'GetProperty', $null, $p.BuiltInDocumentProperties, @('Title'))
  [System.__ComObject].InvokeMember('Value', 'SetProperty', $null, $title, @('DISTILL 사용설명서'))
  $p.SaveAs("$tmp\m.pdf", 32) # ppSaveAsPDF
  $pages = $p.Slides.Count
  $p.Close()
  Copy-Item "$tmp\m.pdf" $out -Force
  "$out · ${pages}장"
} finally {
  if (-not $had -and $pp.Presentations.Count -eq 0) { $pp.Quit() }
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

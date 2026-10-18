# 바탕화면 아이콘용 실행기: 이 저장소의 현재(최신) 코드로 서버를 새로 띄우고 크롬으로 연다.
# - 4310 포트에 예전 서버(node)가 떠 있으면 끄고 다시 시작한다(예전 코드로 열리는 일 방지). node가 아닌 프로그램이면 건드리지 않는다.
# - 서버 창은 최소화로 뜬다. 그 창을 닫으면 서버가 꺼진다.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$repo = Split-Path -Parent $PSScriptRoot
$port = 4310
$url = "http://localhost:$port/"
$probe = "http://127.0.0.1:$port/"  # 상태 확인은 IPv4로(서버는 127.0.0.1에서만 받음 — localhost는 ::1을 먼저 시도해 매번 시간 초과)

foreach ($c in @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)) {
  $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force; Start-Sleep -Milliseconds 500 }
  elseif ($p) { [System.Windows.Forms.MessageBox]::Show("포트 $port 를 다른 프로그램($($p.ProcessName))이 쓰고 있습니다."); exit 1 }
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { [System.Windows.Forms.MessageBox]::Show('Node.js를 찾을 수 없습니다. Node.js를 설치하세요.'); exit 1 }
Start-Process -FilePath $node -ArgumentList 'server.mjs', '--no-open', '--port', "$port" -WorkingDirectory (Join-Path $repo 'app') -WindowStyle Minimized

# 서버가 응답할 때까지 최대 20초 기다린다
$ok = $false
for ($i = 0; $i -lt 80; $i++) {
  try { if ((Invoke-WebRequest $probe -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200) { $ok = $true; break } } catch { }
  Start-Sleep -Milliseconds 250
}
if (-not $ok) { [System.Windows.Forms.MessageBox]::Show('서버가 시작되지 않았습니다. 최소화된 서버 창의 오류를 확인하세요.'); exit 1 }

$chrome = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($chrome) { Start-Process $chrome $url } else { Start-Process $url }

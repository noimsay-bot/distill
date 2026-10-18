import { spawn } from 'node:child_process';

const DIALOGS = {
  media: { title: '미디어 파일 열기', filter: '미디어 파일|*.wav;*.mp4;*.mov;*.mxf;*.mkv;*.avi;*.mp3;*.flac|모든 파일|*.*' },
  project: { title: '복구 프로젝트 열기', filter: '복구 프로젝트|*.json|모든 파일|*.*' },
};

export function dialogCommand(kind, { multiple = false } = {}) {
  const spec = DIALOGS[kind];
  if (!spec) throw new Error('지원하지 않는 파일 선택 종류입니다.');
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class PickerWindow {
  public delegate bool WindowCallback(IntPtr handle, IntPtr data);
  [DllImport("user32.dll")]
  public static extern bool EnumWindows(WindowCallback callback, IntPtr data);
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr handle, out uint processId);
  [DllImport("user32.dll")]
  public static extern int GetWindowText(IntPtr handle, StringBuilder text, int maxCount);
  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr handle, IntPtr after, int x, int y, int width, int height, uint flags);
  public static bool BringToFront(string title) {
    bool found = false;
    uint current = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    EnumWindows((handle, data) => {
      uint processId;
      GetWindowThreadProcessId(handle, out processId);
      if (processId != current) return true;
      var text = new StringBuilder(256);
      GetWindowText(handle, text, text.Capacity);
      if (text.ToString() != title) return true;
      found = SetWindowPos(handle, new IntPtr(-1), 0, 0, 0, 0, 3);
      return false;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Title = '${spec.title}'
$dialog.Filter = '${spec.filter}'
$dialog.CheckFileExists = $true
$dialog.Multiselect = $${multiple}
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 100
$timer.Add_Tick({
  if ([PickerWindow]::BringToFront($dialog.Title)) { $timer.Stop() }
})
try {
  $timer.Start()
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]::Join([char]10, $dialog.FileNames))))
  }
} finally { $timer.Stop(); $timer.Dispose(); $dialog.Dispose(); $owner.Dispose() }
`;
  return ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

// 여러 개를 고르면 경로를 줄바꿈으로 묶어 받는다(Windows 경로에는 줄바꿈이 들어갈 수 없다).
export async function pickLocalFiles(kind, start = spawn) {
  const out = await runDialog(kind, { multiple: true }, start);
  return out ? out.split('\n').filter(Boolean) : [];
}

export function pickLocalFile(kind, start = spawn) {
  return runDialog(kind, {}, start);
}

function runDialog(kind, opts, start) {
  if (process.platform !== 'win32') throw new Error('파일 선택창은 현재 Windows에서만 지원합니다.');
  return new Promise((resolve, reject) => {
    const child = start('powershell.exe', dialogCommand(kind, opts), { windowsHide: true });
    let output = '', error = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { error += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(error.trim() || 'Windows 파일 선택창을 열지 못했습니다.'));
      resolve(output.trim() ? Buffer.from(output.trim(), 'base64').toString('utf8') : null);
    });
  });
}

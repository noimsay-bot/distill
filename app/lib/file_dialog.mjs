import { spawn } from 'node:child_process';

const DIALOGS = {
  media: { title: '미디어 파일 열기', filter: '미디어 파일|*.wav;*.mp4;*.mov;*.mxf;*.mkv;*.avi;*.mp3;*.flac|모든 파일|*.*' },
  project: { title: '복구 프로젝트 열기', filter: '복구 프로젝트|*.json|모든 파일|*.*' },
};

// 선택창을 맨 앞으로: 이 PowerShell 프로세스의 창 중 제목이 같은 것(파일 선택),
// 제목이 없으면(폴더 선택 — 제목을 정할 수 없음) 보이는 대화상자 클래스(#32770)
const PICKER_WINDOW = `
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
  public static extern int GetClassName(IntPtr handle, StringBuilder text, int maxCount);
  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr handle);
  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr handle, IntPtr after, int x, int y, int width, int height, uint flags);
  [StructLayout(LayoutKind.Sequential)]
  public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr handle, out Rect rect);
  [DllImport("user32.dll")]
  public static extern bool SystemParametersInfo(uint action, uint param, out Rect rect, uint winIni);
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr handle);
  public static bool BringToFront(string title) {
    bool found = false;
    uint current = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    EnumWindows((handle, data) => {
      uint processId;
      GetWindowThreadProcessId(handle, out processId);
      if (processId != current) return true;
      var text = new StringBuilder(256);
      if (title == null) {
        if (!IsWindowVisible(handle)) return true;
        GetClassName(handle, text, text.Capacity);
        if (text.ToString() != "#32770") return true;
      } else {
        GetWindowText(handle, text, text.Capacity);
        if (text.ToString() != title) return true;
      }
      // 맨 위(TOPMOST)로 올리고 작업 영역 가운데에 둔다 — 선택창이 숨은 소유 창 기준으로 화면 아래(일부 화면 밖)에 놓이는 일이 있었다(D-149)
      Rect r, work;
      if (GetWindowRect(handle, out r) && SystemParametersInfo(0x30, 0, out work, 0)) {
        int w = r.Right - r.Left, h = r.Bottom - r.Top;
        int x = work.Left + Math.Max(0, (work.Right - work.Left - w) / 2), y = work.Top + Math.Max(0, (work.Bottom - work.Top - h) / 2);
        found = SetWindowPos(handle, new IntPtr(-1), x, y, 0, 0, 1);
      } else found = SetWindowPos(handle, new IntPtr(-1), 0, 0, 0, 0, 3);
      SetForegroundWindow(handle);
      return false;
    }, IntPtr.Zero);
    return found;
  }
}
'@
`;
const encoded = (script) => ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];

export function dialogCommand(kind, { multiple = false } = {}) {
  const spec = DIALOGS[kind];
  if (!spec) throw new Error('지원하지 않는 파일 선택 종류입니다.');
  const script = `${PICKER_WINDOW}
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
  return encoded(script);
}

// 내보내기 저장 폴더 선택. start = 지금 저장 위치(있으면 거기서 시작).
// 예전 FolderBrowserDialog('폴더 찾아보기')는 제목을 붙일 수 없어 맨 앞으로 올리지 못하고 앱 창 뒤에 숨었다(D-149) —
// 파일 열기와 같은 탐색기식 선택창(IFileOpenDialog, 폴더 고르기 모드)에 제목을 붙여 파일 선택창과 같은 방법으로 맨 앞에 올린다.
// 경로는 base64로 넘긴다 — 따옴표·$ 같은 문자가 스크립트를 바꾸지 않게
const FOLDER_TITLE = '저장할 폴더 선택';
export function folderDialogCommand(start = '') {
  const b64 = Buffer.from(String(start || ''), 'utf8').toString('base64');
  const script = `${PICKER_WINDOW}
Add-Type @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] public class FolderPickerRcw { }
[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IPickItem {
  void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
  void GetParent(out IPickItem parent);
  void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
  void GetAttributes(uint mask, out uint attrs);
  void Compare(IPickItem other, uint hint, out int order);
}
[ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IPickDialog {
  [PreserveSig] int Show(IntPtr owner);
  void SetFileTypes(uint n, IntPtr specs);
  void SetFileTypeIndex(uint i);
  void GetFileTypeIndex(out uint i);
  void Advise(IntPtr events, out uint cookie);
  void Unadvise(uint cookie);
  void SetOptions(uint fos);
  void GetOptions(out uint fos);
  void SetDefaultFolder(IPickItem item);
  void SetFolder(IPickItem item);
  void GetFolder(out IPickItem item);
  void GetCurrentSelection(out IPickItem item);
  void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
  void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
  void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
  void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
  void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
  void GetResult(out IPickItem item);
}
public static class FolderPicker {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, ref Guid riid, out IPickItem item);
  // 고른 폴더 경로, 취소하면 null
  public static string Pick(IntPtr owner, string title, string start) {
    var d = (IPickDialog)new FolderPickerRcw();
    try {
      d.SetOptions(0x20 | 0x40 | 0x800); // 폴더 고르기 · 파일 시스템만 · 있는 경로만
      d.SetTitle(title);
      d.SetOkButtonLabel("이 폴더 선택");
      if (!String.IsNullOrEmpty(start) && System.IO.Directory.Exists(start)) {
        var iid = typeof(IPickItem).GUID;
        IPickItem s;
        try { SHCreateItemFromParsingName(System.IO.Path.GetFullPath(start), IntPtr.Zero, ref iid, out s); d.SetFolder(s); } catch { }
      }
      if (d.Show(owner) != 0) return null;
      IPickItem r; d.GetResult(out r);
      string p; r.GetDisplayName(0x80058000, out p); // SIGDN_FILESYSPATH
      return p;
    } finally { Marshal.ReleaseComObject(d); }
  }
}
'@
$start = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 100
$timer.Add_Tick({
  if ([PickerWindow]::BringToFront('${FOLDER_TITLE}')) { $timer.Stop() }
})
try {
  $timer.Start()
  $picked = [FolderPicker]::Pick($owner.Handle, '${FOLDER_TITLE}', $start)
  if ($picked) { [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($picked))) }
} finally { $timer.Stop(); $timer.Dispose(); $owner.Dispose() }
`;
  return encoded(script);
}

// 여러 개를 고르면 경로를 줄바꿈으로 묶어 받는다(Windows 경로에는 줄바꿈이 들어갈 수 없다).
export async function pickLocalFiles(kind, start = spawn) {
  const out = await runPowerShell(dialogCommand(kind, { multiple: true }), start);
  return out ? out.split('\n').filter(Boolean) : [];
}

export function pickLocalFile(kind, start = spawn) {
  return runPowerShell(dialogCommand(kind, {}), start);
}

// 고른 폴더 경로, 취소하면 null
export function pickLocalFolder(startDir, start = spawn) {
  return runPowerShell(folderDialogCommand(startDir), start);
}

// DISTILL 창 안에서는 이 길(PowerShell)을 쓰지 않는다 — 창 프로그램이 직접 띄운다(app/public/pick.js, D-166). 여기는 Edge 앱 창·개발용.
// 백신(V3)이 PowerShell을 악성 행위로 막으면 실행 자체가 거부된다(spawn EPERM) — 알아볼 수 있는 말로 바꾼다
export function blocked(e) {
  if (!e || (e.code !== 'EPERM' && e.code !== 'EACCES')) return e;
  return new Error('백신 프로그램이 Windows 선택창(PowerShell) 실행을 막았습니다. DISTILL 프로그램 창에서 열면 PowerShell 없이 선택창이 뜹니다.');
}

function runPowerShell(args, start) {
  if (process.platform !== 'win32') throw new Error('파일 선택창은 현재 Windows에서만 지원합니다.');
  return new Promise((resolve, reject) => {
    let child;
    try { child = start('powershell.exe', args, { windowsHide: true }); } catch (e) { return reject(blocked(e)); } // EPERM은 spawn이 바로 던진다
    let output = '', error = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { error += chunk; });
    child.on('error', (e) => reject(blocked(e)));
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(error.trim() || 'Windows 파일 선택창을 열지 못했습니다. 백신 프로그램이 PowerShell을 끝냈을 수 있습니다.'));
      resolve(output.trim() ? Buffer.from(output.trim(), 'base64').toString('utf8') : null);
    });
  });
}

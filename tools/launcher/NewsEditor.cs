// DISTILL(D-153, 이름은 D-158) — 자체 창 프로그램. 배포본·설치 폴더의 'DISTILL.exe'.
//  - 화면은 이 프로그램 창 안에 WebView2(Windows에 들어 있는 Microsoft Edge WebView2 런타임)로 그린다. 브라우저 창·주소창·메뉴가 없다.
//  - 편집 엔진(포함된 node + 서버)은 창 없이 뒤에서 돈다. 이 프로그램이 끝나면(정상·강제 모두) 작업 개체(Job)가 엔진·ffmpeg까지 함께 끝낸다.
//  - 한 번에 하나: 다시 실행하면 떠 있는 창을 앞으로.
//  - 닫기(X): 저장 안 한 복구 작업이나 렌더·출력 중이면 먼저 묻는다. 화면의 '종료'는 그대로 닫힌다.
//  - 처음 실행할 때 바탕 화면 아이콘이 없으면 만든다(설치 파일로 설치했으면 설치 때 이미 만듦).
//  - 처음 실행할 때 사용설명서(PDF)를 한 번 연다(D-161).
//  - WebView2 런타임이 없는 PC: 알린 뒤 Edge·Chrome 앱 창(서버 --app)으로 연다.
// 엔진 출력은 %LOCALAPPDATA%\NewsEditor\logs\app.log(지난번 것 app.prev.log).
// 빌드: tools/package.mjs가 Windows의 .NET Framework 4 컴파일러(csc.exe)로 Common.cs와 함께 컴파일(아이콘·WebView2 DLL 참조).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("DISTILL")]
[assembly: AssemblyProduct("DISTILL")]
[assembly: AssemblyDescription("DISTILL — 방송 취재 원본 복구·컷편집(오프라인)")]
[assembly: AssemblyVersion("0.1.10.0")]
[assembly: AssemblyFileVersion("0.1.10.0")]

static class NewsEditorApp {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobExtendedLimit info, int size);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [StructLayout(LayoutKind.Sequential)]
  struct JobBasicLimit {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)]
  struct JobExtendedLimit {
    public JobBasicLimit Basic;
    public IoCounters Io;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }
  delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

  public static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
  public static readonly string ExePath = Assembly.GetExecutingAssembly().Location;
  public static string DataDir { get { return Install.DataDir; } }

  // 이 프로그램(같은 실행 파일)의 창
  static IntPtr FindOwnWindow() {
    IntPtr found = IntPtr.Zero;
    int me = Process.GetCurrentProcess().Id;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var t = new StringBuilder(256); GetWindowText(h, t, t.Capacity);
      if (!t.ToString().StartsWith(Install.AppName)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == me) return true;
      try {
        if (String.Equals(Process.GetProcessById((int)pid).MainModule.FileName, ExePath, StringComparison.OrdinalIgnoreCase)) { found = h; return false; }
      } catch { }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  [STAThread]
  static int Main(string[] args) {
    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);
    Trace("main");
    bool first;
    using (var mutex = new Mutex(true, Install.MutexName, out first)) {
      Trace("mutex first=" + first);
      if (!first) {
        for (int i = 0; i < 40; i++) {
          var h = FindOwnWindow();
          if (h != IntPtr.Zero) { if (IsIconic(h)) ShowWindow(h, 9); SetForegroundWindow(h); return 0; }
          Thread.Sleep(250);
        }
        return 0;
      }
      foreach (var need in new[] { Path.Combine(Root, @"runtime\node.exe"), Path.Combine(Root, @"app\server.mjs"), Path.Combine(Root, @"runtime\shotcut\ffmpeg.exe") }) {
        if (!File.Exists(need)) { Fail("필요한 파일이 없습니다:\n" + need + "\n\n다시 설치하세요."); return 1; }
      }
      // 이 프로세스가 끝나면 엔진(node)·ffmpeg·WebView2를 모두 끝내는 작업 개체
      IntPtr job = CreateJobObject(IntPtr.Zero, null);
      if (job != IntPtr.Zero) {
        var info = new JobExtendedLimit();
        info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(JobExtendedLimit)));
        AssignProcessToJobObject(job, GetCurrentProcess());
      }
      Trace("job");
      EnsureDesktopShortcut();
      Trace("shortcut");
      string wv = null;
      try { wv = CoreWebView2Environment.GetAvailableBrowserVersionString(); } catch { }
      if (String.IsNullOrEmpty(wv)) {
        MessageBox.Show("이 PC에 Microsoft Edge WebView2 런타임이 없어 프로그램 창을 만들 수 없습니다.\nEdge 앱 창으로 엽니다(Windows 업데이트나 IT 부서를 통해 WebView2 런타임을 설치하면 프로그램 창으로 열립니다).",
          Install.AppName, MessageBoxButtons.OK, MessageBoxIcon.Information);
        ShowManualOnce();
        return Engine.RunBlocking("--app");
      }
      Trace("webview2 " + wv);
      var form = new MainForm();
      Application.Run(form);
      return form.ExitCode;
    }
  }

  // 시작 단계 기록 — 진단용 빌드(-define:LAUNCHTRACE)에만 들어간다
  [Conditional("LAUNCHTRACE")]
  public static void Trace(string step) { try { File.AppendAllText(Path.Combine(Path.GetTempPath(), "newseditor-trace.txt"), DateTime.Now.ToString("HH:mm:ss.fff") + " " + step + "\r\n"); } catch { } }

  public static void Fail(string msg) { MessageBox.Show(msg, Install.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error); }

  // 바탕 화면 아이콘: 처음 한 번(지운 뒤에는 다시 만들지 않음). 설치 파일로 설치했으면 설치 때 만들었다
  static void EnsureDesktopShortcut() {
    try {
      string flag = Path.Combine(DataDir, "desktop-shortcut.txt");
      if (File.Exists(flag) || File.Exists(Install.DesktopLink)) return;
      Install.CreateDesktopShortcuts(Root);
      Directory.CreateDirectory(DataDir);
      File.WriteAllText(flag, Install.DesktopLink + "\r\n");
    } catch { }
  }

  // 사용설명서: 이 사용자가 처음 실행할 때 한 번만. 직접 열면 PDF를 보여 주는 프로그램(브라우저 등)이 작업 개체(Job)에 들어가 이 프로그램을 끌 때 같이 꺼진다 —
  // 떠 있는 Windows 탐색기에 열어 달라고 넘긴다
  public static void ShowManualOnce() {
    try {
      string flag = Path.Combine(DataDir, "manual-opened.txt");
      string manual = Path.Combine(Root, Install.ManualName);
      if (File.Exists(flag) || !File.Exists(manual)) return;
      string explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
      using (Process.Start(new ProcessStartInfo(explorer, "\"" + manual + "\"") { UseShellExecute = false })) { }
      Directory.CreateDirectory(DataDir);
      File.WriteAllText(flag, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + Install.Version + "\r\n");
    } catch { }
  }
}

// 편집 엔진(포함된 node + 서버): 창 없이, 출력은 로그 파일로
static class Engine {
  static readonly object LogLock = new object();
  static StreamWriter log;
  static readonly Queue<string> tail = new Queue<string>();
  public static string LogPath;
  public static Process Proc;
  public static event Action<string> Ready;   // 화면 주소
  public static event Action<int> Exited;

  public static void Log(string line) {
    if (line == null) return;
    lock (LogLock) {
      try { log.WriteLine(line); log.Flush(); } catch { }
      tail.Enqueue(line); while (tail.Count > 20) tail.Dequeue();
    }
    if (line.StartsWith("NRS_READY ")) { var h = Ready; if (h != null) h(line.Substring(10).Trim()); }
  }
  public static string Tail() { lock (LogLock) return String.Join("\n", tail.ToArray()); }

  public static void Start(string mode) {
    string logDir = Path.Combine(NewsEditorApp.DataDir, "logs");
    Directory.CreateDirectory(logDir);
    LogPath = Path.Combine(logDir, "app.log");
    try { if (File.Exists(LogPath)) File.Copy(LogPath, Path.Combine(logDir, "app.prev.log"), true); } catch { }
    log = new StreamWriter(LogPath, false, new UTF8Encoding(false));
    Log("[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] 시작: " + NewsEditorApp.Root);
    string shotcut = Path.Combine(NewsEditorApp.Root, @"runtime\shotcut");
    var psi = new ProcessStartInfo(Path.Combine(NewsEditorApp.Root, @"runtime\node.exe"), "server.mjs " + mode) {
      WorkingDirectory = Path.Combine(NewsEditorApp.Root, "app"), UseShellExecute = false, CreateNoWindow = true,
      RedirectStandardOutput = true, RedirectStandardError = true,
      StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
    };
    psi.EnvironmentVariables["SHOTCUT_DIR"] = shotcut;
    psi.EnvironmentVariables["NRS_FFMPEG"] = Path.Combine(shotcut, "ffmpeg.exe");
    psi.EnvironmentVariables["NRS_FFPROBE"] = Path.Combine(shotcut, "ffprobe.exe");
    Proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
    Proc.OutputDataReceived += (s, e) => Log(e.Data);
    Proc.ErrorDataReceived += (s, e) => Log(e.Data);
    Proc.Exited += (s, e) => {
      int code = 0; try { code = Proc.ExitCode; } catch { }
      Log("[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] 엔진 끝남(코드 " + code + ")");
      var h = Exited; if (h != null) h(code);
    };
    Proc.Start();
    Proc.BeginOutputReadLine();
    Proc.BeginErrorReadLine();
  }

  // WebView2가 없을 때: 서버가 Edge·Chrome 앱 창을 열고, 창이 닫히면 끝난다
  public static int RunBlocking(string mode) {
    try { Start(mode); } catch (Exception e) { NewsEditorApp.Fail("편집 엔진을 시작하지 못했습니다:\n" + e.Message); return 1; }
    Proc.WaitForExit();
    return Proc.ExitCode;
  }
}

// 여는 동안의 화면(D-164): 가운데에 로고(app\public\icon.ico의 256px 그림)와 이름
class Splash : Control {
  readonly Bitmap logo = LoadLogo();
  public Splash() { SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true); }

  // ICO 안의 256px 칸은 PNG 그대로다(tools/make_icon.mjs). 읽지 못하면 이름만 보인다
  static Bitmap LoadLogo() {
    try {
      byte[] b = File.ReadAllBytes(Path.Combine(NewsEditorApp.Root, @"app\public\icon.ico"));
      for (int i = 0, n = BitConverter.ToUInt16(b, 4); i < n; i++) {
        int e = 6 + 16 * i;
        if (b[e] != 0) continue; // 0 = 256px
        using (var ms = new MemoryStream(b, BitConverter.ToInt32(b, e + 12), BitConverter.ToInt32(b, e + 8)))
        using (var im = Image.FromStream(ms)) return new Bitmap(im);
      }
    } catch { }
    return null;
  }

  protected override void OnPaint(PaintEventArgs e) {
    var g = e.Graphics;
    float k = g.DpiY / 96f, size = 136 * k, gap = 22 * k;
    g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
    g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;
    using (var font = new Font("Segoe UI", 30 * k, FontStyle.Bold, GraphicsUnit.Pixel))
    using (var brush = new SolidBrush(ForeColor)) {
      var t = g.MeasureString(Install.AppName, font);
      float top = (Height - size - gap - t.Height) / 2;
      if (logo != null) g.DrawImage(logo, (Width - size) / 2, top, size, size);
      g.DrawString(Install.AppName, font, brush, (Width - t.Width) / 2, top + size + gap);
    }
  }
}

class MainForm : Form {
  [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int value, int size);
  // 화면 색(D-158): 화면의 어두운/밝은 전환을 따라 제목줄과 바탕색을 바꾸고, 다음에 열 때의 색으로 적어 둔다
  static string ThemeFile { get { return Path.Combine(NewsEditorApp.DataDir, "theme.txt"); } }
  bool light;
  readonly WebView2 web = new WebView2();
  readonly Splash splash = new Splash();
  readonly DateTime started = DateTime.Now;
  bool allowClose, pageReady;
  public int ExitCode;

  public MainForm() {
    Text = Install.AppName;
    try { Icon = Icon.ExtractAssociatedIcon(NewsEditorApp.ExePath); } catch { }
    try { light = File.Exists(ThemeFile) && File.ReadAllText(ThemeFile).Trim() == "light"; } catch { }
    MinimumSize = new Size(1100, 700);
    StartPosition = FormStartPosition.CenterScreen;
    Size = new Size(1600, 950);
    WindowState = FormWindowState.Maximized;
    splash.Dock = DockStyle.Fill;
    web.Dock = DockStyle.Fill;
    web.Visible = false;
    Controls.Add(web);
    Controls.Add(splash);
    ApplyTheme();
  }

  void ApplyTheme() {
    BackColor = light ? Color.FromArgb(243, 240, 237) : Color.FromArgb(20, 16, 14); // fc-theme.css의 --app-bg
    splash.ForeColor = light ? Color.FromArgb(42, 33, 29) : Color.FromArgb(241, 232, 225); // --text
    web.DefaultBackgroundColor = BackColor;
    if (!IsHandleCreated) return;
    int dark = light ? 0 : 1; // 제목줄(Windows 10 20H1 이후)
    try { DwmSetWindowAttribute(Handle, 20, ref dark, 4); } catch { }
  }

  // 화면은 로고 뒤에서 먼저 그리고, 다 그렸다고 알려 오면(못 알리면 1.5초 뒤) 로고를 치운다 — 사이에 빈 화면이 보이지 않게(D-164)
  readonly TaskCompletionSource<bool> painted = new TaskCompletionSource<bool>();
  async void Reveal() {
    splash.BringToFront();
    web.Visible = true;
    try { await web.CoreWebView2.ExecuteScriptAsync("requestAnimationFrame(()=>requestAnimationFrame(()=>chrome.webview.postMessage('painted')))"); } catch { }
    await Task.WhenAny(painted.Task, Task.Delay(1500));
    await Task.Delay(350); // 그린 화면이 창에 올라올 때까지
    splash.Visible = false;
    NewsEditorApp.ShowManualOnce();
  }

  // 화면이 보내는 말: 'painted'(첫 화면을 그림), 'theme:light' / 'theme:dark'
  void OnWebMessage(string msg) {
    if (msg == "painted") { painted.TrySetResult(true); return; }
    if (msg != null && msg.StartsWith("pick\t", StringComparison.Ordinal)) { BeginInvoke(new Action(() => Pick(msg))); return; } // 받는 처리가 끝난 뒤에 선택창(모달)을 띄운다
    if (msg != "theme:light" && msg != "theme:dark") return;
    bool now = msg == "theme:light";
    if (now == light) return;
    light = now;
    ApplyTheme();
    try { File.WriteAllText(ThemeFile, light ? "light" : "dark"); } catch { }
    var _ = TellTheme();
  }

  // 파일·폴더 선택창(D-166): 'pick\t번호\t종류(media/project/folder)\t여러개(1/0)\t시작 폴더' → 'picked\t번호\t경로들(줄바꿈)' / 'pickerror\t번호\t알림'.
  // 예전엔 서버가 PowerShell로 띄웠는데 백신(V3)이 악성 행위로 보고 PowerShell을 끝내 '확인'이 먹지 않았다 — 이 창이 직접 띄우면 PowerShell이 없다.
  // 선택창의 주인이 이 창이라 맨 앞에 뜨고 화면 밖으로 밀리지 않는다.
  void Pick(string msg) {
    string[] a = msg.Split('\t');
    string id = a.Length > 1 ? a[1] : "", kind = a.Length > 2 ? a[2] : "", start = a.Length > 4 ? a[4] : "";
    bool multiple = a.Length > 3 && a[3] == "1";
    string reply;
    try {
      string[] paths = kind == "folder" ? HostPicker.Folder(Handle, start) : HostPicker.Files(this, kind, multiple);
      reply = "picked\t" + id + "\t" + string.Join("\n", paths);
    } catch (Exception ex) {
      reply = "pickerror\t" + id + "\t" + ("선택창을 열지 못했습니다: " + ex.Message).Replace('\t', ' ').Replace('\n', ' ').Replace('\r', ' ');
    }
    try { web.CoreWebView2.PostWebMessageAsString(reply); } catch { }
  }

  // 창이 기억한 색을 화면 첫 줄보다 먼저 알려 준다(theme.js의 window.nrsHostTheme).
  // 화면의 저장값은 주소(포트)마다 따로라서, 포트가 바뀌어도 고른 색이 이어지게 창 쪽 값을 앞세운다.
  string themeScript;
  async Task TellTheme() {
    try {
      string old = themeScript;
      themeScript = await web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync("window.nrsHostTheme='" + (light ? "light" : "dark") + "';");
      if (old != null) web.CoreWebView2.RemoveScriptToExecuteOnDocumentCreated(old);
    } catch { }
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    ApplyTheme();
  }

  protected override async void OnShown(EventArgs e) {
    base.OnShown(e);
    splash.Refresh(); // 엔진을 켜기 전에 로고부터
    Engine.Ready += (url) => BeginInvoke(new Action(() => Navigate(url)));
    Engine.Exited += (code) => BeginInvoke(new Action(() => EngineExited(code)));
    try { Engine.Start("--embedded"); }
    catch (Exception ex) { NewsEditorApp.Fail("편집 엔진을 시작하지 못했습니다:\n" + ex.Message); ExitCode = 1; allowClose = true; Close(); return; }
    try {
      var opts = new CoreWebView2EnvironmentOptions("--disable-features=msSmartScreenProtection,Translate --no-first-run");
      var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(NewsEditorApp.DataDir, "webview"), opts);
      await web.EnsureCoreWebView2Async(env);
      var c = web.CoreWebView2;
      var s = c.Settings;
      s.AreDevToolsEnabled = false;
      s.IsStatusBarEnabled = false;
      s.AreBrowserAcceleratorKeysEnabled = false; // F5·Ctrl+R(새로 고침)·Ctrl+F·Ctrl+P 같은 브라우저 단축키 끔 — 편집 단축키는 화면이 받음
      s.IsZoomControlEnabled = false;
      s.IsPinchZoomEnabled = false;
      s.IsSwipeNavigationEnabled = false;
      s.IsGeneralAutofillEnabled = false;
      s.IsPasswordAutosaveEnabled = false;
      c.DocumentTitleChanged += (o, a) => { Text = Install.AppName; };
      c.WindowCloseRequested += (o, a) => { allowClose = true; Close(); };            // 화면의 '종료'
      c.WebMessageReceived += (o, a) => { string m = null; try { m = a.TryGetWebMessageAsString(); } catch { } OnWebMessage(m); };
      c.ContainsFullScreenElementChanged += (o, a) => SetFull(c.ContainsFullScreenElement); // 모니터 더블클릭(전체 화면) — 창도 테두리 없이 화면 가득
      c.NewWindowRequested += (o, a) => { a.Handled = true; };                          // 새 창 열지 않음
      c.ContextMenuRequested += (o, a) => { if (!a.ContextMenuTarget.IsEditable) a.Handled = true; }; // 글 칸에서만 복사·붙여넣기 메뉴
      c.ProcessFailed += (o, a) => { if (a.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited || a.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive) try { c.Reload(); } catch { } };
      c.NavigationCompleted += (o, a) => { if (!a.IsSuccess) return; bool first = !pageReady; pageReady = true; if (first) Reveal(); };
      if (File.Exists(ThemeFile)) await TellTheme(); // 아직 고른 적이 없으면 화면의 기본값(다크)
      webReady = true;
      if (pendingUrl != null) web.CoreWebView2.Navigate(pendingUrl);
    } catch (Exception ex) {
      NewsEditorApp.Fail("화면을 만들지 못했습니다(WebView2):\n" + ex.Message + "\n\n로그: " + Engine.LogPath);
      ExitCode = 1; allowClose = true; Close();
    }
  }

  bool full;
  FormWindowState beforeFull;
  void SetFull(bool on) {
    if (on == full) return;
    full = on;
    if (on) {
      beforeFull = WindowState;
      WindowState = FormWindowState.Normal; // 최대화한 채로 테두리만 없애면 작업 표시줄 자리가 남는다
      FormBorderStyle = FormBorderStyle.None;
      WindowState = FormWindowState.Maximized;
    } else {
      WindowState = FormWindowState.Normal;
      FormBorderStyle = FormBorderStyle.Sizable;
      WindowState = beforeFull;
    }
  }

  string pendingUrl;
  bool webReady; // 색을 알려 주는 준비까지 끝난 뒤에 연다
  void Navigate(string url) {
    pendingUrl = url;
    if (webReady) web.CoreWebView2.Navigate(url);
  }

  void EngineExited(int code) {
    if (allowClose) return;
    // 화면의 '종료'로 엔진이 먼저 끝난 경우(코드 0)는 조용히 닫는다
    if (code != 0) NewsEditorApp.Fail("편집 엔진이 " + ((DateTime.Now - started).TotalSeconds < 30 ? "시작하지 못했습니다" : "예기치 않게 끝났습니다") + ".\n\n" + Engine.Tail() + "\n\n로그: " + Engine.LogPath);
    ExitCode = code; allowClose = true; Close();
  }

  // 창의 X: 저장할 작업이 있거나 렌더 중이면 화면이 '종료' 창(저장하고 / 저장 안 하고 / 취소)을 띄운다(D-165).
  // 고르면 화면이 window.close를 불러 WindowCloseRequested로 닫힌다. 물을 것이 없으면 바로 닫는다
  bool asking;
  protected override async void OnFormClosing(FormClosingEventArgs e) {
    if (allowClose || !pageReady || web.CoreWebView2 == null || e.CloseReason == CloseReason.WindowsShutDown) { base.OnFormClosing(e); return; }
    e.Cancel = true;
    if (asking) return;
    asking = true;
    string asked = null;
    try {
      Task<string> t = web.CoreWebView2.ExecuteScriptAsync("!!(window.nrsAskExit && window.nrsAskExit())");
      if (await Task.WhenAny(t, Task.Delay(8000)) == t) asked = t.Result;
    } catch { asked = "false"; }
    if (asked == null && MessageBox.Show(this, "화면이 응답하지 않습니다. 그래도 닫을까요?\n타임라인은 마지막 모습대로 남아 있습니다.", Install.AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) asked = "true";
    asking = false;
    if (asked == "true") { if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal; Activate(); return; }
    allowClose = true;
    Close();
  }

  protected override void OnFormClosed(FormClosedEventArgs e) {
    base.OnFormClosed(e);
    try { if (Engine.Proc != null && !Engine.Proc.HasExited) Engine.Proc.Kill(); } catch { }
  }
}

// 선택창(D-166) — 이 창 프로그램 안에서 띄운다(PowerShell 없음). 파일: WinForms OpenFileDialog(탐색기식).
// 폴더: 같은 탐색기식 선택창(IFileOpenDialog)을 폴더 고르기 모드로 — WinForms의 FolderBrowserDialog는 옛 트리 창이라 쓰지 않는다.
[ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialogRcw { }
[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IPickItem {
  void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
  void GetParent(out IPickItem parent);
  void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
  void GetAttributes(uint mask, out uint attrs);
  void Compare(IPickItem other, uint hint, out int order);
}
[ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IPickDialog {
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
static class HostPicker {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, ref Guid riid, out IPickItem item);

  // 고른 파일들, 취소하면 빈 목록. 종류·필터는 app/lib/file_dialog.mjs의 DIALOGS와 같다
  public static string[] Files(IWin32Window owner, string kind, bool multiple) {
    using (var d = new OpenFileDialog()) {
      if (kind == "project") { d.Title = "복구 프로젝트 열기"; d.Filter = "복구 프로젝트|*.json|모든 파일|*.*"; }
      else if (kind == "media") { d.Title = "미디어 파일 열기"; d.Filter = "미디어 파일|*.wav;*.mp4;*.mov;*.mxf;*.mkv;*.avi;*.mp3;*.flac|모든 파일|*.*"; }
      else throw new ArgumentException("지원하지 않는 파일 선택 종류입니다.");
      d.CheckFileExists = true;
      d.Multiselect = multiple;
      d.RestoreDirectory = true;
      return d.ShowDialog(owner) == DialogResult.OK ? d.FileNames : new string[0];
    }
  }

  // 내보내기 저장 폴더. start = 지금 저장 위치(있으면 거기서 시작). 고른 폴더 하나, 취소하면 빈 목록
  public static string[] Folder(IntPtr owner, string start) {
    var d = (IPickDialog)new FileOpenDialogRcw();
    try {
      d.SetOptions(0x20 | 0x40 | 0x800); // 폴더 고르기 · 파일 시스템만 · 있는 경로만
      d.SetTitle("저장할 폴더 선택");
      d.SetOkButtonLabel("이 폴더 선택");
      if (!String.IsNullOrEmpty(start) && Directory.Exists(start)) {
        var iid = typeof(IPickItem).GUID;
        IPickItem s;
        try { SHCreateItemFromParsingName(Path.GetFullPath(start), IntPtr.Zero, ref iid, out s); d.SetFolder(s); } catch { }
      }
      if (d.Show(owner) != 0) return new string[0]; // 취소(또는 닫음)
      IPickItem r; d.GetResult(out r);
      string p; r.GetDisplayName(0x80058000, out p); // SIGDN_FILESYSPATH
      return String.IsNullOrEmpty(p) ? new string[0] : new[] { p };
    } finally { Marshal.ReleaseComObject(d); }
  }
}

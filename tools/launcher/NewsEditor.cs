// 뉴스 편집기 실행 파일(D-152) — 배포본 맨 위의 '뉴스 편집기.exe'.
// 하는 일:
//  1) 이미 실행 중이면 그 창을 앞으로 가져오고 끝낸다(한 번에 하나).
//  2) 이 프로세스를 '작업 개체(Job)'에 넣는다 — 이 실행 파일이 끝나면(정상·강제 종료 모두) 서버(node)·ffmpeg·앱 창(Edge)이 함께 정리된다.
//  3) 포함된 node로 서버를 콘솔 창 없이 앱 모드(--app)로 띄운다. 서버가 독립된 앱 창을 열고, 창을 닫으면 서버가 끝난다.
//  4) 서버 출력은 %LOCALAPPDATA%\NewsEditor\logs\app.log에 남긴다(지난번 것은 app.prev.log). 시작에 실패하면 로그 끝부분을 보여 준다.
// 빌드: tools/package.mjs가 Windows에 들어 있는 .NET Framework 컴파일러(csc.exe)로 만든다 — 새로 받을 것이 없다.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("뉴스 편집기")]
[assembly: AssemblyProduct("뉴스 편집기")]
[assembly: AssemblyDescription("뉴스 편집기 — 방송 취재 원본 복구·컷편집(오프라인)")]
[assembly: AssemblyVersion("0.1.0.0")]
[assembly: AssemblyFileVersion("0.1.0.0")]

static class NewsEditorLauncher {
  const string AppTitle = "뉴스 편집기";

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
  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)]
  struct JobExtendedLimit {
    public JobBasicLimit Basic;
    public IoCounters Io;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);

  // 앱 창(Edge·Chrome 앱 모드 창: 클래스 Chrome_WidgetWin_1, 제목 = 화면 제목 '뉴스 편집기')
  static IntPtr FindAppWindow() {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var cls = new StringBuilder(64); GetClassName(h, cls, cls.Capacity);
      if (cls.ToString() != "Chrome_WidgetWin_1") return true;
      var title = new StringBuilder(256); GetWindowText(h, title, title.Capacity);
      if (!title.ToString().StartsWith(AppTitle)) return true;
      found = h; return false;
    }, IntPtr.Zero);
    return found;
  }

  static readonly object LogLock = new object();
  static StreamWriter log;
  static readonly Queue<string> tail = new Queue<string>();
  static void Log(string line) {
    if (line == null) return;
    lock (LogLock) {
      try { log.WriteLine(line); log.Flush(); } catch { }
      tail.Enqueue(line); while (tail.Count > 20) tail.Dequeue();
    }
  }

  [STAThread]
  static int Main() {
    bool first;
    using (var mutex = new Mutex(true, @"Local\NewsEditor.App", out first)) {
      if (!first) {
        // 이미 실행 중: 창이 뜰 때까지 조금 기다렸다가 앞으로
        for (int i = 0; i < 40; i++) {
          var h = FindAppWindow();
          if (h != IntPtr.Zero) { if (IsIconic(h)) ShowWindow(h, 9); SetForegroundWindow(h); return 0; }
          Thread.Sleep(250);
        }
        return 0;
      }
      return Run();
    }
  }

  static int Run() {
    string root = AppDomain.CurrentDomain.BaseDirectory;
    string node = Path.Combine(root, @"runtime\node.exe");
    string appDir = Path.Combine(root, "app");
    string shotcut = Path.Combine(root, @"runtime\shotcut");
    foreach (var need in new[] { node, Path.Combine(appDir, "server.mjs"), Path.Combine(shotcut, "ffmpeg.exe") }) {
      if (!File.Exists(need)) {
        MessageBox.Show("필요한 파일이 없습니다:\n" + need + "\n\n배포본 폴더 전체를 복사했는지 확인하세요.", AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
        return 1;
      }
    }

    // 이 실행 파일이 끝나면 딸린 프로세스(서버·ffmpeg·앱 창)를 모두 끝내는 작업 개체
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job != IntPtr.Zero) {
      var info = new JobExtendedLimit();
      info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(JobExtendedLimit)));
      AssignProcessToJobObject(job, GetCurrentProcess());
    }

    // 데이터 폴더 규칙은 서버(paths.mjs)와 같다: %LOCALAPPDATA%\NewsEditor
    string lad = Environment.GetEnvironmentVariable("LOCALAPPDATA");
    if (String.IsNullOrEmpty(lad)) lad = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    string logDir = Path.Combine(lad, @"NewsEditor\logs");
    Directory.CreateDirectory(logDir);
    string logPath = Path.Combine(logDir, "app.log");
    try { if (File.Exists(logPath)) File.Copy(logPath, Path.Combine(logDir, "app.prev.log"), true); } catch { }
    log = new StreamWriter(logPath, false, new UTF8Encoding(false));
    Log("[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] 시작: " + root);

    var psi = new ProcessStartInfo(node, "server.mjs --app") {
      WorkingDirectory = appDir, UseShellExecute = false, CreateNoWindow = true,
      RedirectStandardOutput = true, RedirectStandardError = true,
      StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
    };
    psi.EnvironmentVariables["SHOTCUT_DIR"] = shotcut;
    psi.EnvironmentVariables["NRS_FFMPEG"] = Path.Combine(shotcut, "ffmpeg.exe");
    psi.EnvironmentVariables["NRS_FFPROBE"] = Path.Combine(shotcut, "ffprobe.exe");

    var started = DateTime.Now;
    Process server;
    try { server = Process.Start(psi); }
    catch (Exception e) {
      MessageBox.Show("서버를 시작하지 못했습니다:\n" + e.Message, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
      return 1;
    }
    server.OutputDataReceived += (s, e) => Log(e.Data);
    server.ErrorDataReceived += (s, e) => Log(e.Data);
    server.BeginOutputReadLine();
    server.BeginErrorReadLine();
    server.WaitForExit();
    Log("[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] 서버 끝남(코드 " + server.ExitCode + ")");

    // 코드 3: 이 앱 서버가 이미 떠 있어(.bat 등으로 켠 것) 그 서버로 창만 열었다 — 창이 닫힐 때까지 기다린다(끝나면 창이 같이 닫히므로)
    if (server.ExitCode == 3) {
      for (int i = 0; i < 80 && FindAppWindow() == IntPtr.Zero; i++) Thread.Sleep(250);
      while (FindAppWindow() != IntPtr.Zero) Thread.Sleep(1000);
      lock (LogLock) { try { log.Close(); } catch { } }
      return 0;
    }
    if (server.ExitCode != 0) {
      string last; lock (LogLock) last = String.Join("\n", tail.ToArray());
      MessageBox.Show("뉴스 편집기가 " + ((DateTime.Now - started).TotalSeconds < 30 ? "시작하지 못했습니다" : "예기치 않게 끝났습니다") + ".\n\n" + last + "\n\n로그: " + logPath,
        AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
    lock (LogLock) { try { log.Close(); } catch { } }
    return server.ExitCode;
  }
}

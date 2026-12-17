// DISTILL 실행 파일·설치 파일이 같이 쓰는 것(D-153): 설치 위치, 바로 가기, 'Windows 설정 → 앱'(제거) 등록.
// 시험용: 환경 변수 NRS_SETUP_TEST_ROOT=<폴더>를 주면 바탕 화면·시작 메뉴·기본 설치 위치를 그 폴더 아래로,
// 레지스트리는 HKCU\Software\NewsEditorSetupTest 아래로 돌려 실제 PC 설정을 건드리지 않는다.
using System;
using System.IO;
using System.Reflection;
using Microsoft.Win32;

static class Install {
  public const string AppName = "DISTILL";
  public const string ExeName = "DISTILL.exe";
  public const string ManualName = "DISTILL 사용설명서.pdf"; // tools/package.mjs의 MANUAL과 같아야 한다
  // 예전 이름(D-158에서 바꿈). 데이터 폴더·설치 폴더·등록 키·뮤텍스는 예전 그대로 NewsEditor — 덮어 설치하면 설정·작업 기록이 이어진다
  public const string OldAppName = "뉴스 편집기";
  public const string OldExeName = "뉴스 편집기.exe";
  // 시험 설치(NRS_SETUP_TEST_ROOT)는 따로 — 실제로 실행 중인 DISTILL과 섞이지 않게
  public static string MutexName { get { return TestRoot != null ? @"Local\NewsEditor.App.Test" : @"Local\NewsEditor.App"; } }
  public const string Version = "0.1.10";
  // 사용자 데이터 폴더(설정·작업 기록·로그) — 제거해도 남는다
  public static string DataDir {
    get {
      string lad = Environment.GetEnvironmentVariable("LOCALAPPDATA");
      if (String.IsNullOrEmpty(lad)) lad = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
      return Path.Combine(lad, "NewsEditor");
    }
  }

  public static string TestRoot { get { var t = Environment.GetEnvironmentVariable("NRS_SETUP_TEST_ROOT"); return String.IsNullOrEmpty(t) ? null : t; } }
  static string Sub(string name) { var d = Path.Combine(TestRoot, name); Directory.CreateDirectory(d); return d; }

  public static string DesktopDir { get { return TestRoot != null ? Sub("Desktop") : Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory); } }
  public static string StartMenuDir { get { return TestRoot != null ? Sub("StartMenu") : Environment.GetFolderPath(Environment.SpecialFolder.Programs); } }
  public static string DesktopLink { get { return Path.Combine(DesktopDir, AppName + ".lnk"); } }
  public static string ManualLink { get { return Path.Combine(DesktopDir, AppName + " 사용설명서.lnk"); } }
  public static string StartMenuLink { get { return Path.Combine(StartMenuDir, AppName + ".lnk"); } }
  // 사용자별 설치(관리자 권한 필요 없음): %LOCALAPPDATA%\Programs\NewsEditor
  public static string DefaultInstallDir {
    get {
      if (TestRoot != null) return Path.Combine(TestRoot, @"Programs\NewsEditor");
      return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\NewsEditor");
    }
  }
  public static string UninstallKey { get { return (TestRoot != null ? @"Software\NewsEditorSetupTest" : @"Software\Microsoft\Windows\CurrentVersion") + @"\Uninstall\NewsEditor"; } }

  // 바로 가기(.lnk): Windows에 들어 있는 WScript.Shell로 만든다
  public static void CreateShortcut(string lnk, string target, string args, string desc, string icon = null) {
    var type = Type.GetTypeFromProgID("WScript.Shell");
    object shell = Activator.CreateInstance(type);
    object sc = type.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
    var st = sc.GetType();
    st.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { target });
    st.InvokeMember("Arguments", BindingFlags.SetProperty, null, sc, new object[] { args ?? "" });
    st.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { Path.GetDirectoryName(target) });
    st.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { icon ?? target + ",0" });
    st.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { desc });
    st.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
  }

  // 바탕 화면의 아이콘 둘: 프로그램, 사용설명서(D-161 — 설치 폴더를 찾아 들어가지 않아도 보이게)
  public static void CreateDesktopShortcuts(string dir) {
    CreateShortcut(DesktopLink, Path.Combine(dir, ExeName), "", "DISTILL — 방송 취재 원본 컷편집·복구");
    string manual = Path.Combine(dir, ManualName);
    // 프로그램 아이콘과 헷갈리지 않게 Windows의 도움말(물음표) 그림을 쓴다
    if (File.Exists(manual)) CreateShortcut(ManualLink, manual, "", "DISTILL 사용설명서", Path.Combine(Environment.SystemDirectory, "shell32.dll") + ",23");
  }

  // 예전 이름의 바로 가기 지우기: 이 설치 폴더의 옛 실행 파일을 가리키는 것만(다른 곳에 둔 폴더째 배포본의 아이콘은 건드리지 않음)
  public static void RemoveOldShortcuts(string dir) {
    string old = Path.Combine(Path.GetFullPath(dir), OldExeName);
    foreach (string d in new[] { DesktopDir, StartMenuDir }) {
      try {
        string lnk = Path.Combine(d, OldAppName + ".lnk");
        if (!File.Exists(lnk)) continue;
        var type = Type.GetTypeFromProgID("WScript.Shell");
        object sc = type.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, Activator.CreateInstance(type), new object[] { lnk });
        string target = sc.GetType().InvokeMember("TargetPath", BindingFlags.GetProperty, null, sc, null) as string;
        if (String.Equals(target, old, StringComparison.OrdinalIgnoreCase)) File.Delete(lnk);
      } catch { }
    }
  }

  // 설치된 위치(없으면 null)
  public static string InstalledDir() {
    using (var k = Registry.CurrentUser.OpenSubKey(UninstallKey)) {
      return k == null ? null : k.GetValue("InstallLocation") as string;
    }
  }

  // 제거 명령: Windows 설정(앱)이 묻고 나서 실행한다. 우리 프로그램이 아니라 Windows의 cmd가 지운다 — 만든 프로그램이 실행 파일 폴더를
  // 지우거나 자기를 지우면 다음부터 그 프로그램 실행이 막혔다(백신 V3로 추정, D-153 시험). conhost --headless = 창 없이.
  // 설치 폴더가 다 지워졌을 때만(실행 중이라 남으면 그대로 두고) 아이콘·등록을 지운다. 사용자 데이터는 남긴다.
  public static string UninstallCommand(string dir) {
    string sys = Environment.SystemDirectory;
    string d = Path.GetFullPath(dir).TrimEnd('\\');
    return "\"" + Path.Combine(sys, "conhost.exe") + "\" --headless \"" + Path.Combine(sys, "cmd.exe") + "\" /d /c rmdir /s /q \"" + d + "\" & if not exist \"" + d + "\" ("
      + "del /f /q \"" + DesktopLink + "\" \"" + ManualLink + "\" \"" + StartMenuLink + "\" & reg delete \"HKCU\\" + UninstallKey + "\" /f)";
  }

  public static void Register(string dir, long sizeKb) {
    string exe = Path.Combine(dir, ExeName);
    using (var k = Registry.CurrentUser.CreateSubKey(UninstallKey)) {
      k.SetValue("DisplayName", AppName);
      k.SetValue("DisplayVersion", Version);
      k.SetValue("Publisher", AppName);
      k.SetValue("DisplayIcon", exe + ",0");
      k.SetValue("InstallLocation", dir);
      k.SetValue("UninstallString", UninstallCommand(dir));
      k.SetValue("EstimatedSize", (int)Math.Min(int.MaxValue, sizeKb), RegistryValueKind.DWord);
      k.SetValue("NoModify", 1, RegistryValueKind.DWord);
      k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
      k.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd"));
    }
  }
}

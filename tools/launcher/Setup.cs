// DISTILL 설치 파일(D-153) — 'DISTILL Setup <버전>.exe'. 프로그램 묶음(zip)을 안에 담고 있다.
//  - 사용자별 설치(관리자 권한 필요 없음), 기본 위치 %LOCALAPPDATA%\Programs\NewsEditor
//  - 바탕 화면 아이콘(프로그램·사용설명서)·시작 메뉴, 'Windows 설정 → 앱'에 등록(거기서 제거 — Common.cs UninstallCommand)
//  - 다시 설치(새 버전)는 그 폴더의 프로그램 파일만 바꾼다. 설정·작업 기록(%LOCALAPPDATA%\NewsEditor)은 그대로
//  - '--auto': 창 없이 기본값으로 설치(시험용). 시험은 NRS_SETUP_TEST_ROOT로 실제 바탕 화면·레지스트리를 건드리지 않는다(Common.cs)
using System;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Web.Script.Serialization;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("DISTILL 설치")]
[assembly: AssemblyProduct("DISTILL")]
[assembly: AssemblyVersion("0.1.11.0")]
[assembly: AssemblyFileVersion("0.1.11.0")]

static class SetupMain {
  [STAThread]
  static int Main(string[] args) {
    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);
    if (Array.IndexOf(args, "--auto") >= 0) {
      try { Installer.Run(Install.InstalledDir() ?? Install.DefaultInstallDir, true, true, null); return 0; }
      catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
    }
    Application.Run(new SetupForm());
    return 0;
  }
}

static class Installer {
  public static string Preserved;
  public sealed class Payload { public Entry[] files { get; set; } }
  public sealed class Entry { public string path { get; set; } public string sha256 { get; set; } }

  static string Within(string dir, string name) {
    string root = Path.GetFullPath(dir).TrimEnd('\\') + "\\";
    string file = Path.GetFullPath(Path.Combine(root, name.Replace('/', '\\')));
    if (!file.StartsWith(root, StringComparison.OrdinalIgnoreCase))
      throw new Exception("설치 파일 경로가 잘못되었습니다: " + name);
    return file;
  }

  static bool Verified(string dir) {
    string manifest = Path.Combine(dir, "package-manifest.json");
    var payload = new JavaScriptSerializer { MaxJsonLength = 16777216 }.Deserialize<Payload>(File.ReadAllText(manifest));
    var expected = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { manifest };
    foreach (Entry e in payload.files) {
      string file = Within(dir, e.path);
      if (!expected.Add(file)) return false;
      using (var stream = File.OpenRead(file))
      using (var hash = SHA256.Create()) {
        string digest = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "");
        if (!String.Equals(digest, e.sha256, StringComparison.OrdinalIgnoreCase)) return false;
      }
    }
    if (!expected.Contains(Path.Combine(dir, Install.ExeName)) || !expected.Contains(Path.Combine(dir, "app", "server.mjs"))) return false;
    var dirs = new Stack<string>();
    dirs.Push(dir);
    while (dirs.Count > 0) {
      foreach (string f in Directory.EnumerateFileSystemEntries(dirs.Pop())) {
        var attr = File.GetAttributes(f);
        if ((attr & FileAttributes.ReparsePoint) != 0) return false;
        if ((attr & FileAttributes.Directory) != 0) dirs.Push(f);
        else if (!expected.Contains(f)) return false;
      }
    }
    return true;
  }

  static long Extract(string stage, Action<double, string> progress) {
    long bytes = 0;
    Directory.CreateDirectory(stage);
    using (var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
    using (var zip = new ZipArchive(s, ZipArchiveMode.Read)) {
      int n = zip.Entries.Count, i = 0;
      foreach (var e in zip.Entries) {
        i++;
        string target = Within(stage, e.FullName);
        if (e.FullName.EndsWith("/")) { Directory.CreateDirectory(target); continue; }
        Directory.CreateDirectory(Path.GetDirectoryName(target));
        e.ExtractToFile(target, false);
        bytes += e.Length;
        if (progress != null && (i % 25 == 0 || i == n)) progress(0.85 * i / n, "파일 복사 " + i + " / " + n);
      }
    }
    if (progress != null) progress(0.9, "설치 파일 확인 중…");
    if (!Verified(stage)) throw new Exception("설치 파일 검증에 실패했습니다. 기존 설치를 유지합니다.");
    return bytes;
  }

  // 설치. progress(0~1, 글)는 다른 스레드에서 불린다
  public static void Run(string dir, bool desktop, bool startMenu, Action<double, string> progress) {
    Preserved = null;
    if (String.IsNullOrWhiteSpace(dir)) throw new Exception("설치 위치를 고르세요.");
    dir = Path.GetFullPath(dir.Trim()).TrimEnd('\\');
    if (dir.Length < 4 || dir.StartsWith("E:", StringComparison.OrdinalIgnoreCase) ||
        (dir + "\\").IndexOf("\\CONTENTS\\", StringComparison.OrdinalIgnoreCase) >= 0)
      throw new Exception("설치 전용 폴더를 고르세요.");
    for (var p = new DirectoryInfo(dir); p != null; p = p.Parent)
      if ((p.Exists && (p.Attributes & FileAttributes.ReparsePoint) != 0) || Directory.Exists(Path.Combine(p.FullName, "CONTENTS", "CLIP")))
        throw new Exception("연결 폴더와 P2 카드에는 설치할 수 없습니다.");
    Mutex m;
    if (Install.TestRoot == null && Mutex.TryOpenExisting(Install.MutexName, out m)) { m.Dispose(); throw new Exception("DISTILL(예전 이름: 뉴스 편집기)이 실행 중입니다. 프로그램을 종료한 뒤 다시 설치하세요."); }
    string exe = Path.Combine(dir, Install.ExeName);
    bool existing = Directory.Exists(dir);
    if (existing && Directory.GetFileSystemEntries(dir).Length > 0 &&
        ((!File.Exists(exe) && !File.Exists(Path.Combine(dir, Install.OldExeName))) ||
         !File.Exists(Path.Combine(dir, "package-manifest.json")) || !File.Exists(Path.Combine(dir, "app", "server.mjs"))))
      throw new Exception("기존 DISTILL 설치를 확인하지 못했습니다. 빈 폴더를 고르세요.");
    string stage = dir + ".install-" + Guid.NewGuid().ToString("N");
    string backup = dir + ".previous-" + Guid.NewGuid().ToString("N");
    bool moved = false, placed = false;
    try {
      long bytes = Extract(stage, progress);
      if (existing) { Directory.Move(dir, backup); moved = true; }
      Directory.Move(stage, dir);
      placed = true;
      if (progress != null) progress(1, "바로 가기·등록…");
      Install.Register(dir, bytes / 1024);
      Install.RemoveOldShortcuts(dir);
      if (startMenu) Install.CreateShortcut(Install.StartMenuLink, exe, "", "DISTILL — 방송 취재 원본 컷편집·복구");
      if (desktop) Install.CreateDesktopShortcuts(dir);
    } catch {
      if (placed) Directory.Move(dir, stage);
      if (moved) Directory.Move(backup, dir);
      throw;
    } finally {
      try { if (Directory.Exists(stage)) Directory.Delete(stage, true); } catch {}
    }
    // 파일이 추가·수정된 설치는 통째로 남긴다. 설치 폴더를 제거해도 보관본은 유지된다.
    if (moved) {
      Preserved = backup;
      try {
        if (Directory.GetFileSystemEntries(backup).Length == 0 || Verified(backup)) {
          Directory.Delete(backup, true);
          Preserved = null;
        }
      } catch { }
    }
    // 프로그램이 처음 실행 때 바탕 화면 아이콘을 다시 만들지 않게(사용자가 지운 아이콘은 그대로 둔다)
    try {
      string data = Install.DataDir;
      Directory.CreateDirectory(data);
      File.WriteAllText(Path.Combine(data, "desktop-shortcut.txt"), desktop ? Install.DesktopLink : "(설치 때 만들지 않음)");
    } catch { }
  }
}

class SetupForm : Form {
  readonly TextBox dirBox = new TextBox();
  readonly CheckBox desk = new CheckBox(), menu = new CheckBox(), launch = new CheckBox();
  readonly ProgressBar bar = new ProgressBar();
  readonly Label status = new Label();
  readonly Button ok = new Button(), cancel = new Button(), browse = new Button();
  bool busy, done;

  public SetupForm() {
    Text = Install.AppName + " 설치";
    try { Icon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location); } catch { }
    Font = new Font("Malgun Gothic", 9f);
    SuspendLayout();
    FormBorderStyle = FormBorderStyle.FixedDialog;
    MaximizeBox = false;
    StartPosition = FormStartPosition.CenterScreen;
    ClientSize = new Size(540, 300);

    var pic = new PictureBox { Location = new Point(20, 18), Size = new Size(48, 48), SizeMode = PictureBoxSizeMode.Zoom };
    try { pic.Image = new Icon(Icon, 48, 48).ToBitmap(); } catch { }
    var title = new Label { Text = Install.AppName + " " + Install.Version, Location = new Point(80, 18), AutoSize = true, Font = new Font("Malgun Gothic", 14f, FontStyle.Bold) };
    var sub = new Label { Text = "방송 취재 원본 컷편집·복구 (오프라인)", Location = new Point(82, 50), AutoSize = true, ForeColor = Color.DimGray };
    var dirLabel = new Label { Text = "설치 위치", Location = new Point(20, 92), AutoSize = true };
    dirBox.Location = new Point(20, 112); dirBox.Width = 410;
    dirBox.Text = Install.InstalledDir() ?? Install.DefaultInstallDir;
    browse.Text = "찾아보기…"; browse.Location = new Point(438, 110); browse.Width = 82;
    browse.Click += (s, e) => {
      using (var d = new FolderBrowserDialog { Description = "설치할 폴더", SelectedPath = dirBox.Text }) {
        if (d.ShowDialog(this) == DialogResult.OK) dirBox.Text = Path.Combine(d.SelectedPath, "NewsEditor");
      }
    };
    desk.Text = "바탕 화면에 DISTILL과 사용설명서 아이콘 만들기"; desk.Checked = true; desk.Location = new Point(20, 148); desk.AutoSize = true;
    menu.Text = "시작 메뉴에 등록"; menu.Checked = true; menu.Location = new Point(20, 172); menu.AutoSize = true;
    launch.Text = "설치가 끝나면 실행"; launch.Checked = true; launch.Location = new Point(20, 196); launch.AutoSize = true;
    bar.Location = new Point(20, 228); bar.Width = 500; bar.Height = 14; bar.Maximum = 1000;
    status.Location = new Point(20, 248); status.Width = 330; status.ForeColor = Color.DimGray;
    status.Text = "관리자 권한 없이 이 사용자에게만 설치합니다.";
    ok.Text = "설치"; ok.Location = new Point(352, 258); ok.Width = 80;
    cancel.Text = "취소"; cancel.Location = new Point(440, 258); cancel.Width = 80;
    AcceptButton = ok; CancelButton = cancel;
    ok.Click += (s, e) => { if (done) Close(); else StartInstall(); };
    cancel.Click += (s, e) => { if (!busy) Close(); };
    Controls.AddRange(new Control[] { pic, title, sub, dirLabel, dirBox, browse, desk, menu, launch, bar, status, ok, cancel });
    // 96DPI 기준으로 놓은 배치를 화면 배율에 맞춰 키운다
    AutoScaleDimensions = new SizeF(96f, 96f);
    AutoScaleMode = AutoScaleMode.Dpi;
    ResumeLayout(false);
  }

  protected override void OnFormClosing(FormClosingEventArgs e) { if (busy) e.Cancel = true; base.OnFormClosing(e); }

  void StartInstall() {
    busy = true;
    foreach (Control c in new Control[] { dirBox, browse, desk, menu, ok, cancel }) c.Enabled = false;
    string dir = dirBox.Text; bool d = desk.Checked, m = menu.Checked;
    var t = new Thread(() => {
      string error = null;
      try {
        Installer.Run(dir, d, m, (p, text) => BeginInvoke(new Action(() => { bar.Value = (int)(p * 1000); status.Text = text; })));
      } catch (Exception ex) { error = ex.Message; }
      BeginInvoke(new Action(() => Finish(error, Path.Combine(Path.GetFullPath(dir.Trim()), Install.ExeName))));
    });
    t.IsBackground = true;
    t.Start();
  }

  void Finish(string error, string exe) {
    busy = false;
    if (error != null) {
      status.Text = "설치하지 못했습니다.";
      MessageBox.Show(this, error, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
      foreach (Control c in new Control[] { dirBox, browse, desk, menu, ok, cancel }) c.Enabled = true;
      return;
    }
    done = true;
    bar.Value = 1000;
    status.Text = "설치했습니다.";
    if (Installer.Preserved != null) MessageBox.Show(this, "기존 설치에 추가하거나 변경한 파일이 있어 이전 폴더를 보관했습니다.\n" + Installer.Preserved, Text);
    if (launch.Checked) {
      try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(exe) { WorkingDirectory = Path.GetDirectoryName(exe), UseShellExecute = true }); } catch { }
      Close();
      return;
    }
    ok.Text = "닫기"; ok.Enabled = true;
  }
}

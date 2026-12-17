using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace DevBridgeDesktop {
 static class Program {
  [STAThread]
  static int Main(string[] args) {
   Application.EnableVisualStyles();
   Application.SetCompatibleTextRenderingDefault(false);
   using (var mutex = new System.Threading.Mutex(true, @"Local\DevBridgeDesktop-0.2", out bool owns)) {
    if (!owns) {
     if (args.Length == 0) MessageBox.Show("DevBridge is already running. Close that window before starting another.", "DevBridge");
     return 2;
    }
    using (var form = new Dashboard(args.Length > 0 && args[0] == "--smoke", args.Length > 1 ? args[1] : null)) {
     Application.Run(form);
     return form.ExitCode;
    }
   }
  }
 }
 sealed class Dashboard : Form {
  readonly bool smoke;
  readonly string screenshot;
  readonly WebView2 web = new WebView2();
  Process child;
  string origin;
  string smokeData;
  bool shuttingDown, canClose;
  public int ExitCode { get; private set; }
  public Dashboard(bool smoke, string screenshot) {
   this.smoke = smoke; this.screenshot = screenshot;
   Text = "DevBridge"; Size = new Size(1280, 850); MinimumSize = new Size(850, 650);
   StartPosition = FormStartPosition.CenterScreen; BackColor = Color.FromArgb(12,17,27);
   web.Dock = DockStyle.Fill; web.DefaultBackgroundColor = BackColor; Controls.Add(web);
   Shown += async (s,e) => await StartAsync();
   FormClosing += ClosingAsync;
  }
  async Task StartAsync() {
   try {
    var root = AppDomain.CurrentDomain.BaseDirectory;
    var data = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    if (smoke) {
     smokeData = Path.Combine(Path.GetTempPath(), "DevBridgeSmoke-" + Guid.NewGuid().ToString("N"));
     Directory.CreateDirectory(smokeData);
     data = smokeData;
    }
    var info = new ProcessStartInfo {
     FileName = Path.Combine(root,"node.exe"),
     Arguments = "\"" + Path.Combine(root,"src","desktop","server.mjs") + "\"",
     WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
     RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
    };
    if (smoke) info.EnvironmentVariables["LOCALAPPDATA"] = data;
    child = new Process { StartInfo = info, EnableRaisingEvents = true };
    child.ErrorDataReceived += (s,e) => {}; // No private provider or relay output in GUI logs.
    if (!child.Start()) throw new InvalidOperationException("Unable to start local service.");
    child.BeginErrorReadLine();
    var lineTask = child.StandardOutput.ReadLineAsync();
    if (await Task.WhenAny(lineTask, Task.Delay(15000)) != lineTask) throw new TimeoutException();
    var line = await lineTask;
    if (line == null || !Regex.IsMatch(line, @"^http://127\.0\.0\.1:[0-9]{1,5}/#[A-Za-z0-9_-]{43}$")) throw new InvalidOperationException("Invalid local service handshake.");
    origin = new Uri(line).GetLeftPart(UriPartial.Authority);
    var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(data,"DevBridgeData","WebView2"));
    await web.EnsureCoreWebView2Async(environment);
    var core = web.CoreWebView2;
    core.Settings.AreDevToolsEnabled = false;
    core.Settings.AreDefaultContextMenusEnabled = false;
    core.Settings.AreHostObjectsAllowed = false;
    core.Settings.IsWebMessageEnabled = false;
    core.Settings.IsStatusBarEnabled = false;
    core.NavigationStarting += (s,e) => { e.Cancel = !LocalPage(e.Uri); };
    core.FrameNavigationStarting += (s,e) => { e.Cancel = true; };
    core.NewWindowRequested += (s,e) => { e.Handled = true; };
    core.PermissionRequested += (s,e) => { e.State = CoreWebView2PermissionState.Deny; };
    core.DownloadStarting += (s,e) => { e.Cancel = true; };
    if (smoke) core.NavigationCompleted += async (s,e) => { if (!e.IsSuccess) { ExitCode=1; Close(); return; } await SmokeAsync(); };
    core.Navigate(line);
   } catch {
    ExitCode = 1;
    if (!smoke) MessageBox.Show("DevBridge could not start. Make sure the Microsoft Edge WebView2 Runtime is installed, and close any old DevBridge sessions. Your connection files have not been deleted.", "DevBridge", MessageBoxButtons.OK, MessageBoxIcon.Error);
    Close();
   }
  }
  bool LocalPage(string value) {
   if (!Uri.TryCreate(value,UriKind.Absolute,out Uri uri)) return false;
   return uri.GetLeftPart(UriPartial.Authority) == origin && uri.AbsolutePath == "/" && string.IsNullOrEmpty(uri.Query);
  }
  async Task WaitForJs(string expression) {
   for (int n=0;n<100;n++) {
    if (await web.CoreWebView2.ExecuteScriptAsync(expression) == "true") return;
    await Task.Delay(150);
   }
   throw new TimeoutException("Dashboard smoke check failed");
  }
  bool smokeStarted;
  async Task SmokeAsync() {
   if (smokeStarted) return; smokeStarted=true;
   try {
    await WaitForJs("document.body.dataset.ready === 'true' && document.body.innerText.includes('Host a workspace')");
    await web.CoreWebView2.ExecuteScriptAsync("Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Start private relay').click()");
    await WaitForJs("document.body.innerText.includes('Workspace overview') && document.body.innerText.includes('Host Claude')");
    if (!string.IsNullOrEmpty(screenshot)) {
     using (var output=File.Create(screenshot)) await web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,output);
    }
    await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('[data-view=tasks]').click()");
    await WaitForJs("document.querySelector('h1')?.textContent === 'Task board'");
    await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('[data-view=settings]').click()");
    await WaitForJs("document.querySelector('h1')?.textContent === 'Settings'");
   } catch { ExitCode=1; }
   Close();
  }
  async void ClosingAsync(object sender, FormClosingEventArgs e) {
   if (canClose) return;
   e.Cancel = true;
   if (shuttingDown) return;
   if (!smoke && child != null && !child.HasExited && MessageBox.Show("Closing DevBridge stops the hosted relay and requests stop of any owned managed sessions. Continue?", "Close DevBridge", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
   shuttingDown=true;
   Text="DevBridge · Shutting down";
   try {
    if (child != null && !child.HasExited) {
     child.StandardInput.Close();
     // Preserve the managed runner's shutdown fence. Do not force-kill its process tree.
     while (!await Task.Run(() => child.WaitForExit(15000))) {
      if (smoke) { ExitCode=1; break; }
      MessageBox.Show("DevBridge is still stopping. Please keep this window open until the local service exits.", "DevBridge");
     }
    }
   } catch { ExitCode=1; }
   web.Dispose(); child?.Dispose();
   if (smokeData != null) { try { Directory.Delete(smokeData,true); } catch {} }
   canClose=true; Close();
  }
 }
}

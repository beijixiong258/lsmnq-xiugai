using System.Diagnostics;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args is ["--read-settings"]) return AccessSettings(write: false);
        if (args is ["--write-settings"]) return AccessSettings(write: true);
        using var instance = new Mutex(true, @"Local\ChongzhenGateway.Desktop", out var first);
        if (!first) return 0;
        ApplicationConfiguration.Initialize();
        using var form = new DashboardWindow();
        Application.Run(form);
        return 0;
    }

    private static int AccessSettings(bool write)
    {
        const string path = @"Software\ChongzhenGateway";
        const string name = "Settings";
        try
        {
            if (write)
            {
                using var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
                var value = input.ReadToEnd();
                if (value.Length == 0) return 1;
                using var key = Registry.CurrentUser.CreateSubKey(path, writable: true);
                key.SetValue(name, value, RegistryValueKind.String);
            }
            else
            {
                using var key = Registry.CurrentUser.OpenSubKey(path);
                if (key?.GetValue(name) is string value)
                {
                    using var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
                    output.Write(value);
                }
            }
            return 0;
        }
        catch (Exception)
        {
            return 1;
        }
    }
}

internal sealed class DashboardWindow : Form
{
    private const string PortPrefix = "@CHONGZHEN_PORT ";
    private readonly string userData = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ChongzhenGateway");
    private readonly WebView2 web = new() { Dock = DockStyle.Fill };
    private readonly Label status = new()
    {
        Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, UseMnemonic = false,
        BackColor = Color.FromArgb(22, 21, 22), ForeColor = Color.FromArgb(241, 236, 230),
        Font = new Font("Microsoft YaHei UI", 11), Text = "正在启动",
    };
    private readonly TaskCompletionSource<int> ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly CancellationTokenSource closing = new();
    private Process? gateway;
    private string startupError = "";
    private volatile bool stopped;

    public DashboardWindow()
    {
        Text = "白龙娘网关";
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(1220, 820);
        MinimumSize = new Size(760, 560);
        BackColor = status.BackColor;
        Controls.Add(web);
        Controls.Add(status);
        status.BringToFront();
        Shown += async (_, _) => await StartAsync();
    }

    private async Task StartAsync()
    {
        try
        {
            StartGateway();
            var port = await ready.Task.WaitAsync(TimeSpan.FromSeconds(15), closing.Token);
            if (stopped) return;
            var environment = await CreateWebEnvironmentAsync();
            if (stopped) return;
            await web.EnsureCoreWebView2Async(environment);
            if (stopped) return;
            var view = web.CoreWebView2;
            view.Settings.AreDevToolsEnabled = false;
            view.Settings.IsStatusBarEnabled = false;
            view.Settings.AreHostObjectsAllowed = false;
            view.Settings.IsWebMessageEnabled = false;
            view.NavigationStarting += (_, args) =>
            {
                args.Cancel = !Uri.TryCreate(args.Uri, UriKind.Absolute, out var uri) || uri.Scheme != "http" ||
                    uri.Host != "127.0.0.1" || uri.UserInfo.Length != 0 || uri.Port != port;
            };
            view.NewWindowRequested += (_, args) => args.Handled = true;
            view.NavigationCompleted += (_, args) =>
            {
                if (stopped || gateway?.HasExited != false) return;
                if (args.IsSuccess) status.Visible = false;
                else if (args.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                    ShowStatus("无法加载本地看板，请关闭窗口后重试。");
            };
            view.Navigate($"http://127.0.0.1:{port}/");
        }
        catch (OperationCanceledException) when (stopped) { }
        catch (WebView2RuntimeNotFoundException)
        {
            if (!stopped) ShowStatus("无法加载内置网页运行时，请重新获取完整的网关程序。");
            StopGateway();
        }
        catch (Exception error)
        {
            if (!stopped)
            {
                var message = Volatile.Read(ref startupError);
                ShowStatus(message.Length > 0 ? message : error is System.ComponentModel.Win32Exception
                    ? "无法启动内置网关，请检查程序是否完整、是否被系统拦截。"
                    : "启动网关或内嵌看板失败，请关闭窗口后重试。");
            }
            StopGateway();
        }
    }

    private async Task<CoreWebView2Environment> CreateWebEnvironmentAsync()
    {
        var profile = Path.Combine(userData, "WebView2");
        try
        {
            return await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            var runtime = new DirectoryInfo(Path.Combine(AppContext.BaseDirectory, "webview2"));
            var access = runtime.GetAccessControl();
            foreach (var sid in new[] { "S-1-15-2-1", "S-1-15-2-2" })
            {
                access.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid), FileSystemRights.ReadAndExecute,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
            }
            runtime.SetAccessControl(access);
            return await CoreWebView2Environment.CreateAsync(runtime.FullName, profile);
        }
    }

    private void StartGateway()
    {
        var desktop = Environment.ProcessPath ?? throw new InvalidOperationException("无法确定桌面程序的位置。");
        var assets = AppContext.BaseDirectory;
        var start = new ProcessStartInfo
        {
            FileName = Path.Combine(assets, "node", "node.exe"), WorkingDirectory = Path.GetDirectoryName(desktop)!, UseShellExecute = false,
            CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true,
            RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
        };
        start.Environment["CHONGZHEN_GATEWAY_DESKTOP_EXE"] = desktop;
        start.Environment["CHONGZHEN_GATEWAY_USER_DATA"] = userData;
        start.ArgumentList.Add(Path.Combine(assets, "server.js"));
        start.ArgumentList.Add("--desktop");
        // 只信任本窗口启动的子进程带回的端口，不连接占用端口的其他程序。
        gateway = new Process { StartInfo = start, EnableRaisingEvents = true };
        gateway.OutputDataReceived += (_, args) =>
        {
            var data = args.Data;
            if (data is null || !data.StartsWith(PortPrefix, StringComparison.Ordinal) ||
                !int.TryParse(data.AsSpan(PortPrefix.Length), out var number) || number is < 1 or > 65535) return;
            ready.TrySetResult(number);
        };
        gateway.ErrorDataReceived += (_, args) =>
        {
            if (!string.IsNullOrWhiteSpace(args.Data)) Volatile.Write(ref startupError, args.Data);
        };
        gateway.Exited += (_, _) =>
        {
            if (stopped || closing.IsCancellationRequested) return;
            if (ready.TrySetException(new InvalidOperationException("后台网关已停止。"))) return;
            try
            {
                BeginInvoke(() =>
                {
                    if (!stopped && !closing.IsCancellationRequested)
                        ShowStatus("后台网关已停止，请关闭窗口后重新启动。");
                });
            }
            catch (InvalidOperationException) { }
        };
        gateway.Start();
        gateway.BeginOutputReadLine();
        gateway.BeginErrorReadLine();
    }

    private void ShowStatus(string message)
    {
        status.Text = message;
        status.Visible = true;
        status.BringToFront();
    }

    private void StopGateway()
    {
        var process = gateway;
        gateway = null;
        if (process is null) return;
        try
        {
            if (process.HasExited) return;
            // 关闭父进程的管道写端；若 Node 来不及退出，只结束这个子进程。
            process.StandardInput.Close();
            if (!process.WaitForExit(1600))
            {
                process.Kill();
                process.WaitForExit(1800);
            }
        }
        catch (InvalidOperationException) { }
        finally { process.Dispose(); }
    }

    protected override void OnFormClosed(FormClosedEventArgs args)
    {
        stopped = true;
        closing.Cancel();
        StopGateway();
        base.OnFormClosed(args);
    }
}

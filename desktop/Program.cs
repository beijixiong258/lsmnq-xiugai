using System.Diagnostics;
using System.Text;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        using var instance = new Mutex(true, @"Local\ChongzhenGateway.Desktop", out var first);
        if (!first) return;
        ApplicationConfiguration.Initialize();
        using var form = new DashboardWindow();
        Application.Run(form);
    }
}

internal sealed class DashboardWindow : Form
{
    private const string PortPrefix = "@CHONGZHEN_PORT ";
    private readonly WebView2 web = new() { Dock = DockStyle.Fill };
    private readonly Label status = new()
    {
        Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, UseMnemonic = false,
        BackColor = Color.FromArgb(22, 21, 22), ForeColor = Color.FromArgb(241, 236, 230),
        Font = new Font("Microsoft YaHei UI", 11), Text = "正在启动崇祯网关…",
    };
    private readonly TaskCompletionSource<int> ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly CancellationTokenSource closing = new();
    private Process? gateway;
    private string startupError = "";
    private volatile bool stopped;

    public DashboardWindow()
    {
        Text = "崇祯网关";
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
            var profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ChongzhenGateway", "WebView2");
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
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
            if (!stopped) ShowStatus("未找到 Microsoft Edge WebView2 Runtime，请安装后重试。");
            StopGateway();
        }
        catch (Exception error)
        {
            if (!stopped)
            {
                var message = Volatile.Read(ref startupError);
                ShowStatus(message.Length > 0 ? message : error is System.ComponentModel.Win32Exception
                    ? "无法启动 Windows Node.js。请检查 Node.js 是否安装。"
                    : "启动网关或内嵌看板失败。请检查 Node.js、WebView2 Runtime 和 config.json。");
            }
            StopGateway();
        }
    }

    private void StartGateway()
    {
        var root = AppContext.BaseDirectory;
        var node = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
        var entry = Path.Combine(root, "server.js");
        if (!File.Exists(entry)) throw new FileNotFoundException("请把桌面程序放在网关项目根目录。");
        var start = new ProcessStartInfo
        {
            FileName = File.Exists(node) ? node : "node.exe", WorkingDirectory = root, UseShellExecute = false,
            CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true,
            RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
        };
        start.ArgumentList.Add(entry);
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

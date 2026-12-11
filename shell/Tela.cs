// tela-shell: double-click launcher. Owns the Node server + an Edge app window.
// The UI itself lives in app\* and can be replaced by the in-app updater.
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class TelaShell
{
    static string exeDir;
    static string dataDir;
    static string logDir;
    static Process node;
    static Process shell;
    static int port;

    [STAThread]
    static int Main(string[] argv)
    {
        Trace("=== main pid=" + Process.GetCurrentProcess().Id + " args=" + string.Join(" ", argv));
        try { return Run(argv); }
        catch (Exception ex)
        {
            Trace("FATAL " + ex);
            Fail("启动失败：\n" + ex.Message);
            return 9;
        }
    }

    static int Run(string[] argv)
    {
        exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        dataDir = Environment.GetEnvironmentVariable("TELA_SHELL_DATA");
        if (string.IsNullOrEmpty(dataDir))
            dataDir = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) + "\\TelaUI";
        logDir = Path.Combine(dataDir, "logs");
        Trace("start exeDir=" + exeDir);
        Directory.CreateDirectory(logDir);

        string nodeExe = Path.Combine(exeDir, "node\\node.exe");
        string appDir = Path.Combine(exeDir, "app");
        string serverJs = Path.Combine(appDir, "server.js");
        Trace("files node=" + File.Exists(nodeExe) + " server=" + File.Exists(serverJs));
        if (!File.Exists(nodeExe) || !File.Exists(serverJs))
        {
            Fail("安装不完整：缺少 node\\node.exe 或 app\\server.js。\n请重新解压完整的 TelaApp 压缩包。");
            return 2;
        }

        bool selftest = Array.IndexOf(argv, "--selftest") >= 0;
        string portFile = Path.Combine(dataDir, "port.txt");
        bool isOnly;
        using (var mutex = new Mutex(true, "Local\\TelaShell.SingleInstance", out isOnly))
        {
            Trace("mutex first=" + isOnly);
            if (!isOnly && !selftest)
            {
                Trace("second instance: reopen the window of the running one");
                var sw = Stopwatch.StartNew();
                while (sw.ElapsedMilliseconds < 12000)
                {
                    string known = ReadPort(portFile);
                    if (!string.IsNullOrEmpty(known) && ServerAlive("http://127.0.0.1:" + known + "/"))
                    {
                        OpenWindow(Int32.Parse(known), "");
                        return 0;
                    }
                    Thread.Sleep(300);
                }
                Trace("first instance still starting; exiting quietly");
                return 0;
            }
            return Serve(nodeExe, appDir, serverJs, portFile, !selftest);
        }
    }

    static int Serve(string nodeExe, string appDir, string serverJs, string portFile, bool openUi)
    {
        port = PickPort();
        Trace("port=" + port);
        try
        {
            if (File.Exists(portFile)) { File.SetAttributes(portFile, FileAttributes.Normal); File.Delete(portFile); }
            File.WriteAllText(portFile, port.ToString());
        }
        catch (Exception ex) { Trace("port file skipped: " + ex.Message); }

        var psi = new ProcessStartInfo(nodeExe, "\"server.js\"");
        psi.WorkingDirectory = appDir;
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.EnvironmentVariables["TELA_UI_PORT"] = port.ToString();
        psi.EnvironmentVariables["TELA_UI_NO_OPEN"] = "1";
        psi.EnvironmentVariables["TELA_UI_DATA"] = dataDir;

        try { node = Process.Start(psi); }
        catch (Exception ex)
        {
            Trace("spawn failed " + ex.Message);
            Fail("无法启动内置运行时：\n" + ex.Message);
            return 3;
        }
        Trace("spawned node pid=" + node.Id);

        var pump = new Thread(() => Pump(node)) { IsBackground = true };
        pump.Start();

        string url = "http://127.0.0.1:" + port + "/";
        if (!WaitForServer(url, node, 60000))
        {
            Trace("server not ready; exited=" + node.HasExited);
            TryKill(node);
            Fail("界面服务没有在 60 秒内就绪。\n日志：" + Path.Combine(logDir, "shell-server.log"));
            return 4;
        }
        Trace("server ready");

        if (!openUi)
        {
            Trace("selftest ok; stopping");
            TryKill(node);
            try { File.Delete(portFile); } catch { }
            return 0;
        }

        OpenWindow(port, "");

        while (true)
        {
            Thread.Sleep(400);
            if (node.HasExited) { Trace("node exited"); break; }
            if (shell != null && shell.HasExited) { Trace("window closed"); break; }
        }

        TryKill(node);
        try { File.Delete(portFile); } catch { }
        Trace("bye");
        return 0;
    }

    static void OpenWindow(int p, string cachedPort)
    {
        int cached = 0;
        Int32.TryParse(cachedPort, out cached);
        int use = p > 0 ? p : cached;
        if (use <= 0) use = 7788;
        string url = "http://127.0.0.1:" + use + "/";
        string edge = FindEdge();
        try
        {
            if (edge != null)
            {
                var psi = new ProcessStartInfo(edge,
                    "--app=" + url +
                    " --user-data-dir=\"" + Path.Combine(dataDir, "browser") + "\"" +
                    " --window-size=1480,960 --no-first-run --no-default-browser-check");
                psi.UseShellExecute = false;
                shell = Process.Start(psi);
                Trace("edge pid=" + shell.Id);
            }
            else
            {
                Process.Start(url);
                Trace("opened default browser");
            }
        }
        catch (Exception ex)
        {
            Trace("open window failed " + ex.Message);
            Fail("无法打开界面窗口：\n" + ex.Message);
        }
    }

    static string FindEdge()
    {
        string[] candidates =
        {
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86) + "\\Microsoft\\Edge\\Application\\msedge.exe",
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles) + "\\Microsoft\\Edge\\Application\\msedge.exe"
        };
        foreach (var c in candidates) if (File.Exists(c)) return c;
        return null;
    }

    static bool WaitForServer(string url, Process proc, int timeoutMs)
    {
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            if (proc.HasExited) return false;
            try
            {
                var req = WebRequest.Create(url + "api/state");
                req.Timeout = 1200;
                using (var res = req.GetResponse()) return true;
            }
            catch { }
            Thread.Sleep(300);
        }
        return false;
    }

    static int PickPort()
    {
        for (int p = 7788; p <= 7800; p++)
        {
            var l = new TcpListener(IPAddress.Loopback, p);
            try { l.Start(); l.Stop(); return p; }
            catch { l.Stop(); }
        }
        return 7788;
    }

    static string ReadPort(string file)
    {
        try { return File.ReadAllText(file).Trim(); } catch { return ""; }
    }

    static string WaitPortFile(string file, int timeoutMs)
    {
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            string v = ReadPort(file);
            if (!string.IsNullOrEmpty(v)) return v;
            Thread.Sleep(200);
        }
        return "";
    }

    static bool ServerAlive(string url)
    {
        try
        {
            var req = WebRequest.Create(url + "api/state");
            req.Timeout = 1500;
            using (var res = req.GetResponse()) return true;
        }
        catch { return false; }
    }

    static void Pump(Process proc)
    {
        try
        {
            string line;
            while ((line = proc.StandardError.ReadLine()) != null) WriteLog(line);
            while ((line = proc.StandardOutput.ReadLine()) != null) WriteLog(line);
        }
        catch { }
    }

    static void WriteLog(string line)
    {
        try { File.AppendAllText(Path.Combine(logDir, "shell-server.log"), line + Environment.NewLine); }
        catch { }
    }

    static void TryKill(Process p)
    {
        if (p == null) return;
        try { if (!p.HasExited) p.Kill(); } catch { }
        try
        {
            Process.Start(new ProcessStartInfo("taskkill", "/PID " + p.Id + " /T /F")
            { CreateNoWindow = true, UseShellExecute = false }).WaitForExit(4000);
        }
        catch { }
        try { if (!p.WaitForExit(4000)) Trace("node pid " + p.Id + " still alive after kill"); }
        catch { }
    }

    static void Trace(string line)
    {
        string stamp = DateTime.Now.ToString("HH:mm:ss.fff") + " " + line;
        try { Console.Error.WriteLine(stamp); } catch { }
        string dir = dataDir;
        if (string.IsNullOrEmpty(dir))
            dir = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) + "\\TelaUI";
        try
        {
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "shell-trace.log"), stamp + Environment.NewLine);
        }
        catch
        {
            string[] spots = { Path.Combine(Path.GetTempPath(), "tela-shell-trace.log"),
                               Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "shell-trace.log") };
            foreach (var spot in spots)
            {
                try { File.AppendAllText(spot, stamp + Environment.NewLine); break; }
                catch { }
            }
        }
    }

    static void Fail(string message)
    {
        try { MessageBox.Show(message, "tela", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
        catch { }
    }
}

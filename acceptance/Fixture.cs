// Standalone low-risk Windows Forms GUI test fixture for DSHdive M0/M1 acceptance.
// Compiles cleanly with built-in .NET Framework csc.exe (/target:winexe) so it has its own
// isolated executable identity (never grants CUA permission to powershell.exe).
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class DshdiveM1Fixture {
  [DllImport("user32.dll")]
  private static extern bool SetProcessDPIAware();

  [STAThread]
  public static void Main(string[] args) {
    SetProcessDPIAware();
    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);

    string instance = args.Length > 0 && !string.IsNullOrWhiteSpace(args[0]) ? args[0] : "A";
    string reportDir = args.Length > 1 && !string.IsNullOrWhiteSpace(args[1])
      ? args[1]
      : Path.Combine(Path.GetTempPath(), "DSHdive-acceptance");
    int autoCloseMs = 0;
    if (args.Length > 2) int.TryParse(args[2], out autoCloseMs);
    string readyFile = args.Length > 3 ? args[3] : null;

    Directory.CreateDirectory(reportDir);
    string runId = Guid.NewGuid().ToString("D");
    string logFile = Path.Combine(reportDir, "fixture-" + instance + "-" + runId + ".ndjson");
    var clock = Stopwatch.StartNew();
    int seq = 0;
    int count = 0;

    var utf8NoBom = new UTF8Encoding(false);
    Action<string> record = (ev) => {
      seq += 1;
      string line = "{\"fixture\":\"DSHdive M1 authorized test fixture\","
        + "\"runId\":\"" + runId + "\","
        + "\"instance\":\"" + instance + "\","
        + "\"pid\":" + Process.GetCurrentProcess().Id + ","
        + "\"sequence\":" + seq + ","
        + "\"elapsedMs\":" + clock.ElapsedMilliseconds + ","
        + "\"event\":\"" + ev + "\","
        + "\"count\":" + count + "}" + Environment.NewLine;
      File.AppendAllText(logFile, line, utf8NoBom);
    };

    var form = new Form {
      Text = "DSHdive M1 Fixture - " + instance,
      AccessibleName = "DSHdive M1 Fixture " + instance,
      ClientSize = new Size(460, 220),
      StartPosition = FormStartPosition.Manual,
      Location = new Point(120, 120),
      BackColor = Color.FromArgb(24, 34, 52),
      ForeColor = Color.White,
      ShowInTaskbar = true,
    };

    var label = new Label {
      AutoSize = true,
      Location = new Point(26, 26),
      Font = new Font("Segoe UI", 13f, FontStyle.Bold),
      Text = "Count: 0",
      AccessibleName = "Count: 0",
      ForeColor = Color.White,
    };

    var button = new Button {
      Text = "Increment fixture counter",
      AccessibleName = "Increment fixture counter",
      Size = new Size(280, 44),
      Location = new Point(26, 74),
      BackColor = Color.FromArgb(46, 114, 210),
      ForeColor = Color.White,
      FlatStyle = FlatStyle.Flat,
    };
    button.Click += (s, e) => {
      count += 1;
      label.Text = "Count: " + count;
      label.AccessibleName = "Count: " + count;
      record("increment");
    };

    var marker = new Button {
      Text = "Record manual checkpoint",
      AccessibleName = "Record manual checkpoint",
      Size = new Size(280, 38),
      Location = new Point(26, 134),
      BackColor = Color.FromArgb(40, 56, 78),
      ForeColor = Color.White,
      FlatStyle = FlatStyle.Flat,
    };
    marker.Click += (s, e) => record("manual-checkpoint");

    form.Controls.Add(label);
    form.Controls.Add(button);
    form.Controls.Add(marker);

    Timer timer = null;
    if (autoCloseMs > 0) {
      timer = new Timer { Interval = autoCloseMs };
      timer.Tick += (s, e) => { timer.Stop(); form.Close(); };
      timer.Start();
    }

    form.Shown += (s, e) => {
      form.Refresh();
      Application.DoEvents();
      record("shown");
      if (!string.IsNullOrWhiteSpace(readyFile)) {
        string json = "{\"event\":\"ready\",\"pid\":" + Process.GetCurrentProcess().Id
          + ",\"title\":\"" + form.Text.Replace("\\", "\\\\").Replace("\"", "\\\"")
          + "\",\"logFile\":\"" + logFile.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
        File.WriteAllText(readyFile, json, utf8NoBom);
      }
    };
    form.FormClosed += (s, e) => {
      if (timer != null) { timer.Stop(); timer.Dispose(); }
      record("closed");
    };

    Application.Run(form);
    form.Dispose();
  }
}

// Minimal stand-ins for the System.Windows.Forms calls TowerFall makes
// (window chrome tweaks, level-editor file dialogs, message boxes, clipboard).
using System;

namespace System.Windows.Forms
{
    public enum DialogResult { None = 0, OK = 1, Cancel = 2, Abort = 3, Retry = 4, Ignore = 5, Yes = 6, No = 7 }
    public enum FormWindowState { Normal = 0, Minimized = 1, Maximized = 2 }

    public class Control
    {
        private static readonly Form form = new Form();
        public static Control FromHandle(IntPtr handle) => form;
        public Form FindForm() => form;
    }

    public class Form : Control
    {
        public bool ControlBox { get; set; }
        public FormWindowState WindowState { get; set; }
    }

    public abstract class CommonDialog
    {
        public DialogResult ShowDialog() => DialogResult.Cancel;
    }

    public abstract class FileDialog : CommonDialog
    {
        public string FileName { get; set; } = "";
        public bool AddExtension { get; set; }
        public bool CheckFileExists { get; set; }
        public bool CheckPathExists { get; set; }
        public string DefaultExt { get; set; }
        public string Filter { get; set; }
        public string InitialDirectory { get; set; }
        public bool RestoreDirectory { get; set; }
    }

    public class OpenFileDialog : FileDialog { public OpenFileDialog() { } }
    public class SaveFileDialog : FileDialog { public SaveFileDialog() { } }

    public static class MessageBox
    {
        public static Action<string> Handler;
        public static DialogResult Show(string text)
        {
            Console.WriteLine("[MessageBox] " + text);
            Handler?.Invoke(text);
            return DialogResult.OK;
        }
    }

    public static class Clipboard
    {
        public static Action<string> Handler;
        public static void SetText(string text) => Handler?.Invoke(text);
    }
}

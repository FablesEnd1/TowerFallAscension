using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices.JavaScript;
using Microsoft.Xna.Framework;

namespace TowerFallWeb
{
    public static partial class Program
    {
        private static Game game;

        public static void Main()
        {
            // Make sure the replacement assemblies are loaded before the game asks for them.
            _ = typeof(Game).Assembly;
            _ = typeof(SharpDX.DisposeBase).Assembly;
            Console.WriteLine("TowerFall Web host ready.");
        }

        [JSImport("onMessageBox", "main.js")]
        internal static partial void OnMessageBox(string text);

        /// <summary>Patch and boot the game from files the player placed at <paramref name="root"/>.</summary>
        [JSExport]
        public static string Start(string root)
        {
            try
            {
                Directory.CreateDirectory(Patcher.SaveDir);
                Directory.SetCurrentDirectory(root);
                System.Windows.Forms.MessageBox.Handler = OnMessageBox;

                // On desktop the intro plays Content/SFX/MMG.wav while the background loader is
                // still running. Here loading finishes first and points the SFX prefix at
                // DarkWorldContent/, which lacks that file, so mirror it there (in memory only).
                string dwSfx = Path.Combine(root, "DarkWorldContent", "SFX");
                string mmg = Path.Combine(root, "Content", "SFX", "MMG.wav");
                if (Directory.Exists(dwSfx) && File.Exists(mmg) && !File.Exists(Path.Combine(dwSfx, "MMG.wav")))
                    File.Copy(mmg, Path.Combine(dwSfx, "MMG.wav"));

                byte[] patched = Patcher.Patch(File.ReadAllBytes(Path.Combine(root, "TowerFall.exe")));
                Assembly tf = Assembly.Load(patched);

                Type mainMenu = tf.GetType("TowerFall.MainMenu", true);
                mainMenu.GetField("NoQuit", BindingFlags.Public | BindingFlags.Static)?.SetValue(null, true);

                Type tfGame = tf.GetType("TowerFall.TFGame", true);
                game = (Game)Activator.CreateInstance(tfGame, new object[] { false });
                game.RunWebBegin();
                return "";
            }
            catch (Exception e)
            {
                Console.WriteLine(e.ToString());
                return e.ToString();
            }
        }

        /// <summary>Advance one frame; called from requestAnimationFrame.</summary>
        [JSExport]
        public static string Frame()
        {
            try
            {
                game.Tick();
                return "";
            }
            catch (Exception e)
            {
                Console.WriteLine(e.ToString());
                return e.ToString();
            }
        }
    }
}

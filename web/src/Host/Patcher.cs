using System;
using System.IO;
using System.Linq;
using Mono.Cecil;
using Mono.Cecil.Cil;

namespace TowerFallWeb
{
    /// <summary>
    /// Rewrites the player's own TowerFall.exe in memory so it runs on FNA in the browser:
    ///  * XNA 4.0 assembly references  -> FNA
    ///  * SharpDX / WinForms references -> TFWeb.Stubs
    ///  * save/log directory            -> /save (persisted to IndexedDB)
    /// Nothing is written back to disk and no game code ships with the site.
    /// </summary>
    public static class Patcher
    {
        public const string SaveDir = "/save";

        public static byte[] Patch(byte[] exe)
        {
            using var input = new MemoryStream(exe);
            var module = ModuleDefinition.ReadModule(input, new ReaderParameters { ReadingMode = ReadingMode.Deferred });

            var fna = new AssemblyNameReference("FNA", new Version(0, 0, 0, 0));
            var stubs = new AssemblyNameReference("TFWeb.Stubs", new Version(0, 0, 0, 0));
            module.AssemblyReferences.Add(fna);
            module.AssemblyReferences.Add(stubs);

            foreach (var tr in module.GetTypeReferences())
            {
                if (tr.Scope is not AssemblyNameReference scope) continue;
                if (scope.Name.StartsWith("Microsoft.Xna.Framework", StringComparison.Ordinal)) tr.Scope = fna;
                else if (scope.Name.StartsWith("SharpDX", StringComparison.Ordinal) || scope.Name == "System.Windows.Forms") tr.Scope = stubs;
            }
            foreach (var old in module.AssemblyReferences.Where(r =>
                r.Name.StartsWith("Microsoft.Xna.Framework", StringComparison.Ordinal) ||
                r.Name.StartsWith("SharpDX", StringComparison.Ordinal) ||
                r.Name == "System.Windows.Forms").ToList())
            {
                module.AssemblyReferences.Remove(old);
            }

            ReplaceBodyWithString(module, "TowerFall.TFGame", "GetSavePath", SaveDir + "/");
            ReplaceBodyWithString(module, "TowerFall.Editor.EditorBase", "get_WorkshopDirectory", "Workshop");

            // A 32-bit-only flag would be meaningless here; clear it so the runtime doesn't care.
            module.Attributes &= ~ModuleAttributes.Required32Bit;
            module.Architecture = TargetArchitecture.I386;

            using var output = new MemoryStream();
            module.Write(output);
            return output.ToArray();
        }

        private static void ReplaceBodyWithString(ModuleDefinition module, string typeName, string methodName, string value)
        {
            var type = module.GetType(typeName);
            var method = type?.Methods.FirstOrDefault(m => m.Name == methodName && m.HasBody);
            if (method == null)
            {
                Console.WriteLine($"[patcher] {typeName}.{methodName} not found; skipping");
                return;
            }
            method.Body.Instructions.Clear();
            method.Body.ExceptionHandlers.Clear();
            method.Body.Variables.Clear();
            var il = method.Body.GetILProcessor();
            il.Emit(OpCodes.Ldstr, value);
            il.Emit(OpCodes.Ret);
        }
    }
}

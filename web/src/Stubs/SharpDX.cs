// Minimal stand-ins for the SharpDX DirectInput API surface TowerFall touches.
// DirectInput doesn't exist in the browser; gamepads go through FNA's GamePad
// (SDL2 -> HTML5 Gamepad API) instead, so these report no devices.
using System;
using System.Collections.Generic;

namespace SharpDX
{
    public abstract class DisposeBase : IDisposable
    {
        public void Dispose() { }
    }
}

namespace SharpDX.DirectInput
{
    public enum CooperativeLevel { Exclusive = 1, NonExclusive = 2, Foreground = 4, Background = 8, NoWinKey = 16 }
    public enum DeviceClass { All = 0, Device = 1, Pointer = 2, Keyboard = 3, GameControl = 4 }
    [Flags]
    public enum DeviceEnumerationFlags { AllDevices = 0, AttachedOnly = 1, ForceFeedback = 256, IncludeAliases = 65536, IncludePhantoms = 131072, IncludeHidden = 262144 }

    public class DeviceInstance
    {
        public Guid InstanceGuid;
        public Guid ProductGuid;
        public string ProductName = "";
    }

    public class Capabilities
    {
        public int AxeCount;
        public int ButtonCount;
        public int PovCount;
    }

    public class DirectInput : DisposeBase
    {
        public DirectInput() { }
        public bool IsDeviceAttached(Guid deviceGuid) => false;
        public IList<DeviceInstance> GetDevices(DeviceClass deviceClass, DeviceEnumerationFlags flags) => new List<DeviceInstance>();
    }

    public class Device : DisposeBase
    {
        public Capabilities Capabilities => new Capabilities();
        public DeviceInstance Information => new DeviceInstance();
        public void Acquire() { }
        public void Unacquire() { }
        public void SetCooperativeLevel(IntPtr handle, CooperativeLevel level) { }
    }

    public struct RawJoystickState { }
    public struct JoystickUpdate { }

    public class JoystickState
    {
        public JoystickState() { }
        public bool[] Buttons { get; } = new bool[128];
        public int X { get; }
        public int Y { get; }
        public int Z { get; }
        public int RotationX { get; }
        public int RotationY { get; }
        public int RotationZ { get; }
        public int[] PointOfViewControllers { get; } = new int[] { -1, -1, -1, -1 };
    }

    public class CustomDevice<T, R, U> : Device where T : class, new() where R : struct where U : struct
    {
        public void GetCurrentState(ref T data) { if (data == null) data = new T(); }
    }

    public class Joystick : CustomDevice<JoystickState, RawJoystickState, JoystickUpdate>
    {
        public Joystick(DirectInput directInput, Guid deviceGuid) { }
    }
}

$user = [Microsoft.Win32.Registry]::CurrentUser
$appKey = 'Software\be2d03f1-5a50-5358-a11a-7efa8bbfa2d2'
function Read-InstallLocation {
  $key = $user.OpenSubKey($appKey)
  if ($key) { try { $key.GetValue('InstallLocation') } finally { $key.Dispose() } }
}
# NSIS replaces the installation key on upgrade. Keep ownership independent.
$ownerKey = 'Software\Koed\Desktop'
function Read-ManagedDirectory {
  $key = $user.OpenSubKey($ownerKey)
  if (!$key) { return }
  try { $key.GetValue('KoedCommandDirectory') } finally { $key.Dispose() }
}
function Write-ManagedDirectory($value) {
  $key = $user.CreateSubKey($ownerKey)
  try {
    if ($null -eq $value) { $key.DeleteValue('KoedCommandDirectory', $false) }
    else { $key.SetValue('KoedCommandDirectory', $value, 'String') }
  } finally { $key.Dispose() }
}
function Read-MachinePath { [string][Environment]::GetEnvironmentVariable('Path','Machine') }
function Read-UserPath {
  $key = $user.OpenSubKey('Environment')
  try {
    $value = $key.GetValue('Path', $null, 'DoNotExpandEnvironmentNames')
    $kind = if ($null -eq $value) { 'ExpandString' } else { [string]$key.GetValueKind('Path') }
    if ($kind -notin @('String','ExpandString')) { throw 'Unsupported Windows PATH value type.' }
    @{ Value=$value; Kind=$kind }
  } finally { $key.Dispose() }
}
function Notify-EnvironmentChange {
  # A stalled window must not hold up setup or turn a committed write into a failure.
  try {
    if (-not ('Koed.EnvironmentChange' -as [type])) {
      Add-Type -Namespace Koed -Name EnvironmentChange -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
'@
    }
    $result = [UIntPtr]::Zero
    # HWND_BROADCAST, WM_SETTINGCHANGE, SMTO_ABORTIFHUNG
    [void][Koed.EnvironmentChange]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 250, [ref]$result)
  } catch { [Console]::Error.WriteLine('Could not notify Windows of the PATH change.') }
}
function Write-UserPath($before, $next) {
  $key = $user.OpenSubKey('Environment', $true)
  try {
    $current = Read-UserPath
    if ($current.Value -cne $before.Value -or $current.Kind -ne $before.Kind) {
      throw 'Windows PATH changed during setup. Retry.'
    }
    if ($null -eq $next) { $key.DeleteValue('Path', $false) }
    else { $key.SetValue('Path', $next, $before.Kind) }
  } finally { $key.Dispose() }
}

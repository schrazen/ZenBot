Set WshShell = CreateObject("WScript.Shell")
Set FSO = CreateObject("Scripting.FileSystemObject")
RootDir = FSO.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = RootDir
ExePath = FSO.BuildPath(RootDir, "tools\launcher\bin\Release\net8.0-windows\ZenLauncher.exe")

If FSO.FileExists(ExePath) Then
    WshShell.Run """" & ExePath & """", 1, False
Else
    WshShell.Run """" & FSO.BuildPath(RootDir, "launch-dashboard.cmd") & """", 0, False
End If

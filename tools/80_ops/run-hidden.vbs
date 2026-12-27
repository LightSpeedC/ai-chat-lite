' ps1 を、窓を出さずに起動する (課題 i261227-02)。
'
' 「ログオンしているときだけ実行」のタスクが powershell.exe を直接起動すると、
' そのたびに窓が開く。-WindowStyle Hidden は、窓を作ってから隠すのでちらつく。
' conhost --headless は窓を作らないが、終了コードがいつも 0 になり、
' 失敗がタスクの履歴に残らない。
'
' 使い方: wscript.exe //B //Nologo run-hidden.vbs <ps1> [引数...]
' 終了コードは ps1 のものをそのまま返す。起動できなければ 1 を返す。
Option Explicit

Dim shell, commandLine, i, exitCode

If WScript.Arguments.Count = 0 Then WScript.Quit 1

commandLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File"
For i = 0 To WScript.Arguments.Count - 1
	commandLine = commandLine & " """ & WScript.Arguments(i) & """"
Next

' ここから先の失敗は、必ず 0 以外で返す (0 で返すと、控えの失敗に気づけない)
On Error Resume Next
Set shell = CreateObject("WScript.Shell")
If Err.Number <> 0 Then WScript.Quit 1
exitCode = shell.Run(commandLine, 0, True)
If Err.Number <> 0 Then WScript.Quit 1
On Error GoTo 0

WScript.Quit exitCode

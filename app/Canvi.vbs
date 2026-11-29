' Abre Canvi como app (sin consola): node server.mjs --app
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
CreateObject("WScript.Shell").Run "node """ & root & "\server.mjs"" --app", 0, False

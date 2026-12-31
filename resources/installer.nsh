; electron-builder ends what runs from the install folder, but misses it when exactly one process is left:
; in Windows PowerShell a single CimInstance has no Count. One connected agent then blocks the whole update.
!macro customInit
  System::Call 'kernel32::SetEnvironmentVariable(t "MOTORPOOL_INSTALL_DIR", t "$INSTDIR\")'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$env:MOTORPOOL_INSTALL_DIR, 'OrdinalIgnoreCase') -and $$_.CommandLine -match 'mcp\.js' } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }"`
  Pop $0
!macroend

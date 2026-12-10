; Tambahan untuk installer Nayaka (dipakai electron-builder lewat nsis.include).
; Antigravity CLI tidak boleh dibagikan ulang di dalam installer ini, jadi installer menawarkan untuk
; menjalankan skrip pemasangan resmi dari Google (butuh internet). Dilewati kalau agy sudah ada,
; atau kalau installer dijalankan diam-diam (/S).

!macro customInstall
  IfFileExists "$LOCALAPPDATA\agy\bin\agy.exe" aruniklabs_agy_done
  nsExec::ExecToStack 'cmd.exe /c where agy'
  Pop $0
  Pop $1
  StrCmp $0 "0" aruniklabs_agy_done
  MessageBox MB_YESNO|MB_ICONQUESTION "Pasang juga Antigravity CLI (agy) dari Google?$\r$\nButuh koneksi internet. Jendela PowerShell akan terbuka selama pemasangan.$\r$\n$\r$\nAlso install Antigravity CLI (agy) from Google?$\r$\nNeeds an internet connection. A PowerShell window opens during installation." /SD IDNO IDNO aruniklabs_agy_done
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "irm https://antigravity.google/cli/install.ps1 | iex"' $2
  StrCmp $2 "0" aruniklabs_agy_done
  MessageBox MB_OK|MB_ICONEXCLAMATION "Antigravity CLI belum terpasang (kode $2). Kamu bisa memasangnya nanti dari tombol Pasang di Nayaka.$\r$\n$\r$\nAntigravity CLI was not installed (code $2). You can install it later with the Install button in Nayaka." /SD IDOK
  aruniklabs_agy_done:
!macroend

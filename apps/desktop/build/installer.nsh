!macro customUnInstall
  ; An upgrade replaces the app in place. Keep the user's login and CLI preferences.
  ${IfNot} ${isUpdated}
    ; Match the exact Windows login item registered by launch-at-startup.ts.
    ; A different installation may have taken over the same value name.
    ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Koed"
    ${If} $R0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --background'
    ${OrIf} $R0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "--background"'
    ${OrIf} $R0 == '$INSTDIR\${APP_EXECUTABLE_FILENAME} --background'
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Koed"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "Koed"
    ${EndIf}
    ReadRegStr $R0 HKCU "Software\Koed\Desktop" "KoedCommandDirectory"
    ${If} $R0 == "$INSTDIR\resources\windows-native\bin"
      ; Before NSIS removes the app, use Desktop's own PATH operation.
      System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")'
      nsExec::ExecToLog /TIMEOUT=15000 '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "$INSTDIR\resources\app.asar\dist-electron\cli-install\windows-uninstall.js"'
      Pop $R0
      System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)'
      ${If} $R0 != 0
        MessageBox MB_ICONEXCLAMATION|MB_OK "Koed could not remove its user PATH entry. Review your Windows environment settings." /SD IDOK
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

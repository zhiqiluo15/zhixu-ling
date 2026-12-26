Unicode true
!ifdef FAST
  SetCompress off
!else
  SetCompressor /SOLID lzma
  SetCompressorDictSize 64
!endif
ManifestDPIAware true
ManifestLongPathAware true

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "WinVer.nsh"
!insertmacro GetOptions

!ifndef APP_VERSION
  !define APP_VERSION "1.0.0"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR must point to the assembled release directory"
!endif
!ifndef OUT_FILE
  !error "OUT_FILE must be specified"
!endif

!ifndef APP_VERSION_NUM
  !define APP_VERSION_NUM "1.3.0.0"
!endif

!define APP_NAME "智序之灵"
!define APP_EXE "zhixu-ling.exe"
!define APP_REGKEY "Software\ZhixuLing"
!define APP_UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\ZhixuLing"
!define APP_SHORTCUT "智序之灵.lnk"

Name "${APP_NAME}"
OutFile "${OUT_FILE}"
InstallDir "" ; 留空以区分命令行 /D= 与默认/注册表/环境变量目录
RequestExecutionLevel user
ShowInstDetails show
ShowUnInstDetails show
VIProductVersion "${APP_VERSION_NUM}"
VIAddVersionKey /LANG=2052 "ProductName" "智序之灵"
VIAddVersionKey /LANG=2052 "FileDescription" "智序之灵安装程序"
VIAddVersionKey /LANG=2052 "CompanyName" "智序之灵"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "MIT License"

Var UserRoot
Var Isolated
Var NoShortcuts
Var NoRegistry

!define MUI_ICON "${NSISDIR}\Contrib\Graphics\Icons\modern-install.ico"
!define MUI_UNICON "${NSISDIR}\Contrib\Graphics\Icons\modern-uninstall.ico"
!define MUI_WELCOMEPAGE_TITLE "欢迎安装智序之灵"
!define MUI_WELCOMEPAGE_TEXT "将安装到当前用户目录，不需要管理员权限。$\r$\n$\r$\n配置、会话与凭据保存在用户数据目录，升级默认保留。"
!define MUI_FINISHPAGE_TITLE "智序之灵安装完成"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "启动智序之灵"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "智序之灵需要 Windows 10 或更高版本。"
    Abort
  ${EndIf}
  StrCpy $Isolated "0"
  StrCpy $NoShortcuts "0"
  StrCpy $NoRegistry "0"
  ClearErrors
  ${GetOptions} $CMDLINE "/NOSHORTCUTS" $R0
  ${IfNot} ${Errors}
    StrCpy $NoShortcuts "1"
    StrCpy $Isolated "1"
  ${EndIf}
  ClearErrors
  ${GetOptions} $CMDLINE "/NOREGISTRY" $R0
  ${IfNot} ${Errors}
    StrCpy $NoRegistry "1"
    StrCpy $Isolated "1"
  ${EndIf}
  StrCpy $UserRoot "$LOCALAPPDATA\zhixu-ling"
  ReadEnvStr $R0 "ZHIXU_LING_ROOT"
  ${If} $R0 == ""
    ${If} $NoRegistry = "0"
      ReadRegStr $R0 HKCU "${APP_REGKEY}" "UserRoot"
    ${EndIf}
  ${EndIf}
  ${If} $R0 != ""
    StrCpy $UserRoot $R0
  ${EndIf}
  ${If} $INSTDIR == "" ; /D= 已给出显式目录时不得被环境变量或注册表覆盖
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\zhixu-ling"
    ${If} $NoRegistry = "0"
      ReadRegStr $R0 HKCU "${APP_REGKEY}" "InstallDir"
      ${If} $R0 != ""
        StrCpy $INSTDIR $R0
      ${EndIf}
      ReadEnvStr $R0 "ZHIXU_LING_INSTALL_DIR"
      ${If} $R0 != ""
        StrCpy $INSTDIR $R0
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd

Section "智序之灵" SecMain
  SetOutPath "$INSTDIR"
  InitPluginsDir
  CreateDirectory "$PLUGINSDIR\lib"

  File "/oname=$INSTDIR\使用说明.txt" "${SOURCE_ROOT}\installer\使用说明.txt"
  File "/oname=$INSTDIR\安装-智序之灵.cmd" "${SOURCE_ROOT}\installer\安装-智序之灵.cmd"
  File "/oname=$INSTDIR\卸载-智序之灵.cmd" "${SOURCE_ROOT}\installer\卸载-智序之灵.cmd"
  File "/oname=$INSTDIR\install.ps1" "${SOURCE_ROOT}\scripts\install-local.ps1"
  File "/oname=$INSTDIR\uninstall.ps1" "${SOURCE_ROOT}\scripts\uninstall-local.ps1"
  File "/oname=$PLUGINSDIR\close-installed.ps1" "${SOURCE_ROOT}\scripts\close-installed.ps1"
  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\close-installed.ps1" -InstallDir "$INSTDIR"'
  Pop $0
  Pop $1
  DetailPrint $1

  ${If} ${FileExists} "$INSTDIR\install-manifest.json"
    File "/oname=$PLUGINSDIR\backup-local-modifications.ps1" "${SOURCE_ROOT}\scripts\backup-local-modifications.ps1"
    File "/oname=$PLUGINSDIR\lib\sha256.ps1" "${SOURCE_ROOT}\scripts\lib\sha256.ps1"
    backupRetry:
    nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\backup-local-modifications.ps1" -InstallDir "$INSTDIR" -UserRoot "$UserRoot"'
    Pop $0
    Pop $1
    DetailPrint $1
    ${If} $0 != 0
      MessageBox MB_ICONSTOP|MB_RETRYCANCEL|MB_DEFBUTTON2 "升级前备份本地修改失败（退出码 $0）。$\r$\n$1$\r$\n$\r$\n请关闭占用文件的程序后重试；也可以取消安装，手动备份后再试。" /SD IDCANCEL IDRETRY backupRetry
      Abort
    ${EndIf}
  ${EndIf}

  ; 核心运行目录整目录替换；本地差异已在上面备份。
  RMDir /r "$INSTDIR\src"
  RMDir /r "$INSTDIR\web"
  RMDir /r "$INSTDIR\scripts"
  ; 1.1.0 及更早版本的旧 DSH 载荷与旧内置运行时一并清掉；智序运行时由本次 STAGE_DIR\zhixu 重新铺入。
  RMDir /r "$INSTDIR\dsh-tools"
  RMDir /r "$INSTDIR\zhixu"
  SetOutPath "$INSTDIR"
  File /r "${STAGE_DIR}\*.*"

  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\scripts\post-install.ps1" -InstallDir "$INSTDIR" -UserRoot "$UserRoot" -Version "${APP_VERSION}"'
  Pop $0
  Pop $1
  DetailPrint $1

  WriteUninstaller "$INSTDIR\Uninstall ${APP_NAME}.exe"

  ${If} $NoShortcuts = "0"
    CreateShortCut "$DESKTOP\${APP_SHORTCUT}" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
    CreateDirectory "$SMPROGRAMS\${APP_NAME}"
    CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_SHORTCUT}" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  ${EndIf}

  ${If} $NoRegistry = "0"
    WriteRegStr HKCU "${APP_REGKEY}" "InstallDir" "$INSTDIR"
    WriteRegStr HKCU "${APP_REGKEY}" "UserRoot" "$UserRoot"
    WriteRegStr HKCU "${APP_REGKEY}" "Version" "${APP_VERSION}"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "DisplayName" "${APP_NAME}"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "DisplayVersion" "${APP_VERSION}"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "Publisher" "智序之灵"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "DisplayIcon" "$INSTDIR\${APP_EXE},0"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "UninstallString" '"$INSTDIR\Uninstall ${APP_NAME}.exe"'
    WriteRegStr HKCU "${APP_UNINSTKEY}" "QuietUninstallString" '"$INSTDIR\Uninstall ${APP_NAME}.exe" /S'
    WriteRegDWORD HKCU "${APP_UNINSTKEY}" "NoModify" 1
    WriteRegDWORD HKCU "${APP_UNINSTKEY}" "NoRepair" 1
  ${EndIf}

  DetailPrint "安装完成：$INSTDIR"
  DetailPrint "用户数据：$UserRoot（升级与卸载默认保留）"
SectionEnd

Function un.onInit
  StrCpy $NoShortcuts "0"
  StrCpy $NoRegistry "0"
  ClearErrors
  ${GetOptions} $CMDLINE "/NOSHORTCUTS" $R0
  ${IfNot} ${Errors}
    StrCpy $NoShortcuts "1"
  ${EndIf}
  ClearErrors
  ${GetOptions} $CMDLINE "/NOREGISTRY" $R0
  ${IfNot} ${Errors}
    StrCpy $NoRegistry "1"
  ${EndIf}
  StrCpy $R2 ""
  ${If} $NoRegistry = "0"
    ReadRegStr $R2 HKCU "${APP_REGKEY}" "UserRoot"
  ${EndIf}
  StrCpy $UserRoot "$LOCALAPPDATA\zhixu-ling"
  ReadEnvStr $R0 "ZHIXU_LING_ROOT"
  ${If} $R0 != ""
    StrCpy $UserRoot $R0
  ${ElseIf} $R2 != ""
    StrCpy $UserRoot $R2
  ${EndIf}
FunctionEnd

Section "Uninstall" SecUninstall
  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\scripts\close-installed.ps1" -InstallDir "$INSTDIR"'
  Pop $0
  Pop $1
  DetailPrint $1

  StrCpy $0 "0"
  ${If} ${Silent}
    ClearErrors
    ${GetOptions} $CMDLINE "/PURGEDATA" $R1
    ${IfNot} ${Errors}
      StrCpy $0 "1"
    ${EndIf}
  ${Else}
    MessageBox MB_ICONQUESTION|MB_YESNO|MB_DEFBUTTON2 "是否同时删除智序之灵的配置、会话和凭据数据？$\r$\n$\r$\n选择“否”将保留 $UserRoot，便于以后重新安装。" /SD IDNO IDYES purgeData IDNO keepData
    purgeData:
    StrCpy $0 "1"
    keepData:
  ${EndIf}

  ${If} $0 = "1"
    nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\scripts\remove-user-data.ps1" -UserRoot "$UserRoot" -InstallDir "$INSTDIR"'
    Pop $0
    Pop $1
    DetailPrint $1
    ${If} $0 != 0
      MessageBox MB_ICONEXCLAMATION "用户数据删除失败（退出码 $0），程序文件仍将卸载。$\r$\n$1" /SD IDOK
    ${EndIf}
  ${EndIf}

  ; 只删除已知程序文件/目录，保留用户自行放入安装目录的未知文件。
  RMDir /r "$INSTDIR\src"
  RMDir /r "$INSTDIR\web"
  RMDir /r "$INSTDIR\docs"
  RMDir /r "$INSTDIR\scripts"
  RMDir /r "$INSTDIR\dsh-tools"
  RMDir /r "$INSTDIR\zhixu"
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\node_modules"
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\desktop"
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\package.json"
  Delete "$INSTDIR\package-lock.json"
  Delete "$INSTDIR\pricing.json"
  Delete "$INSTDIR\config.example.json"
  Delete "$INSTDIR\install-manifest.json"
  Delete "$INSTDIR\.zhixu-ling-install.json"
  Delete "$INSTDIR\README.md"
  Delete "$INSTDIR\CHANGELOG.md"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\PRIVACY.md"
  Delete "$INSTDIR\NOTICE.md"
  Delete "$INSTDIR\install.ps1"
  Delete "$INSTDIR\uninstall.ps1"
  Delete "$INSTDIR\安装-智序之灵.cmd"
  Delete "$INSTDIR\卸载-智序之灵.cmd"
  Delete "$INSTDIR\使用说明.txt"
  Delete "$INSTDIR\Uninstall ${APP_NAME}.exe"

  ${If} $NoShortcuts = "0"
    Delete "$DESKTOP\${APP_SHORTCUT}"
    Delete "$SMPROGRAMS\${APP_NAME}\${APP_SHORTCUT}"
    RMDir "$SMPROGRAMS\${APP_NAME}"
  ${EndIf}
  ${If} $NoRegistry = "0"
    DeleteRegKey HKCU "${APP_UNINSTKEY}"
    DeleteRegKey HKCU "${APP_REGKEY}"
  ${EndIf}
  RMDir "$INSTDIR"
  DetailPrint "卸载完成；用户数据目录如存在则保留：$UserRoot"
SectionEnd

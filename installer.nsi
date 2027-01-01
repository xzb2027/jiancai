; 简账 NSIS 安装脚本
!define APP_NAME "简账"
!define APP_VERSION "2027.1.2"
!define APP_EXE "简账.exe"
!define SRC_EXE "jiancai.exe"
!define APP_PUBLISHER "简账"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "简账-安装包.exe"
InstallDir "$PROGRAMFILES64\${APP_NAME}"
InstallDirRegKey HKLM "Software\${APP_NAME}" "InstallDir"
RequestExecutionLevel admin
SetCompressor /SOLID lzma

; 界面
!include "MUI2.nsh"
!define MUI_ABORTWARNING
!define MUI_ICON "src-tauri\icons\icon.ico"
!define MUI_UNICON "src-tauri\icons\icon.ico"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

; 安装
Section "MainSection" SEC01
  SetOutPath "$INSTDIR"
  File "src-tauri\target\x86_64-pc-windows-gnu\release\${SRC_EXE}"
  ; exe 静态导入 WebView2Loader.dll，必须与 exe 同级分发。
  !if /FileExists "src-tauri\target\x86_64-pc-windows-gnu\release\WebView2Loader.dll"
    File "src-tauri\target\x86_64-pc-windows-gnu\release\WebView2Loader.dll"
  !endif
  ; 先清残留 .old，避免 Rename 因目标存在失败
  Delete /REBOOTOK "$INSTDIR\${APP_EXE}.old"
  IfFileExists "$INSTDIR\${APP_EXE}" 0 no_old_exe
    ClearErrors
    Rename "$INSTDIR\${APP_EXE}" "$INSTDIR\${APP_EXE}.old"
    IfErrors 0 no_old_exe
      MessageBox MB_OK|MB_ICONSTOP "无法替换 $INSTDIR\${APP_EXE}（文件被占用）。$\r$\n请先关闭正在运行的简账后重新安装。" /SD IDOK
      Abort
  no_old_exe:
  ClearErrors
  Rename "$INSTDIR\${SRC_EXE}" "$INSTDIR\${APP_EXE}"
  IfErrors 0 rename_ok
    IfFileExists "$INSTDIR\${APP_EXE}.old" 0 +2
      Rename "$INSTDIR\${APP_EXE}.old" "$INSTDIR\${APP_EXE}"   ; 回滚
    MessageBox MB_OK|MB_ICONSTOP "安装失败：无法写入 $INSTDIR\${APP_EXE}。$\r$\n请检查目录权限或关闭占用程序。" /SD IDOK
    Abort
  rename_ok:
  Delete /REBOOTOK "$INSTDIR\${APP_EXE}.old"
  ; 清理旧版“简财”的快捷方式，避免开始菜单/桌面同时出现两个入口
  Delete "$DESKTOP\简财.lnk"
  Delete "$SMPROGRAMS\简财\简财.lnk"
  Delete "$SMPROGRAMS\简财\卸载.lnk"
  RMDir "$SMPROGRAMS\简财"
  ; 写注册表
  WriteRegStr HKLM "Software\${APP_NAME}" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}" "DisplayName" "${APP_NAME} ${APP_VERSION}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}" "DisplayVersion" "${APP_VERSION}"
  ; 卸载器（图标由 MUI_UNICON 嵌入，与主程序一致）
  WriteUninstaller "$INSTDIR\uninstall.exe"
  ; 开始菜单
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\卸载.lnk" "$INSTDIR\uninstall.exe"
SectionEnd

; 卸载
Section "Uninstall"
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\${SRC_EXE}"
  Delete "$INSTDIR\${APP_EXE}.old"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\uninstall.exe"
  ; 用户账本数据默认保留，询问后才删除。
  ; 实际数据位置：%APPDATA%\com.jiancai.app（SQLite 账本、系统凭据密文）与 %LOCALAPPDATA%\com.jiancai.app（WebView 缓存）。
  MessageBox MB_YESNO|MB_ICONQUESTION "是否同时删除简账的本机看板数据？$\r$\n$\r$\n位置：$\r$\n%APPDATA%\com.jiancai.app$\r$\n%LOCALAPPDATA%\com.jiancai.app$\r$\n$\r$\n选择「否」：仅卸载程序，保留看板数据与同步设置（以后重装还能接着用）。" /SD IDNO IDYES del_user_data
    Goto keep_user_data
  del_user_data:
    RMDir /r "$APPDATA\com.jiancai.app"
    RMDir /r "$LOCALAPPDATA\com.jiancai.app"
  keep_user_data:
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\卸载.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"
  DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}"
  DeleteRegKey HKLM "Software\${APP_NAME}"
SectionEnd
Unicode true
RequestExecutionLevel user

!include "MUI2.nsh"
!include "x64.nsh"

Name "Mintlayer Nexus Setup"
OutFile "${NEXUS_OUTPUT}/mintlayer-nexus-windows-x64-setup.exe"
InstallDir "$LOCALAPPDATA\Programs\Mintlayer Nexus Setup"
VIProductVersion "${NEXUS_FILE_VERSION}.0"
VIAddVersionKey "ProductName" "Mintlayer Nexus Setup"
VIAddVersionKey "CompanyName" "Mintlayer"
VIAddVersionKey "FileDescription" "Mintlayer Nexus Setup"
VIAddVersionKey "FileVersion" "${NEXUS_VERSION}"
VIAddVersionKey "LegalCopyright" "Mintlayer"

!define GUIDED_LAUNCHER "$INSTDIR\launch-setup.cmd"
!define MUI_ICON "../deploy/favicon.ico"
!define MUI_FINISHPAGE_RUN "${GUIDED_LAUNCHER}"
!define MUI_FINISHPAGE_RUN_FUNCTION LaunchNexus
!define MUI_FINISHPAGE_RUN_TEXT "Launch Mintlayer Nexus Setup"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\MintlayerNexusGuidedSetup"

Function .onInit
  ${IfNot} ${IsNativeAMD64}
    MessageBox MB_OK|MB_ICONSTOP "This installer requires Windows on an x64 PC." /SD IDOK
    Abort
  ${EndIf}
  SetShellVarContext current
  SetRegView 64
FunctionEnd

Function LaunchNexus
  ClearErrors
  ExecShell "open" "${GUIDED_LAUNCHER}"
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONSTOP "Couldn't launch setup. Open Mintlayer Nexus Setup from Start."
  ${EndIf}
FunctionEnd

Section "Mintlayer Nexus Setup"
  SetOutPath "$INSTDIR"
  File "${NEXUS_PAYLOAD}/setup.ps1"
  File "${NEXUS_PAYLOAD}/windows.ps1"
  File "${NEXUS_PAYLOAD}/VERSION"
  File "windows-docker.ps1"
  File "launch-setup.cmd"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\Mintlayer Nexus Setup.lnk" "${GUIDED_LAUNCHER}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "Mintlayer Nexus Setup"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${NEXUS_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Mintlayer"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  SetRegView 64
  Delete "$SMPROGRAMS\Mintlayer Nexus Setup.lnk"
  Delete "$INSTDIR\setup.ps1"
  Delete "$INSTDIR\windows.ps1"
  Delete "$INSTDIR\VERSION"
  Delete "$INSTDIR\windows-docker.ps1"
  Delete "$INSTDIR\launch-setup.cmd"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
SectionEnd

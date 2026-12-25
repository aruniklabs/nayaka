; The look of the Windows installer: the dark theme of the app instead of the grey pages of NSIS.
; Tauri includes this file before it adds its own pages, so the texts and colors below win.
; The colors are the --mc-* ones of window/src/renderer/styles.css. High contrast mode keeps the colors of Windows.

!define NAYAKA_BG 111214
!define NAYAKA_SIDE 1C2233
!define NAYAKA_FIELD 181A1D
!define NAYAKA_TEXT F0EDE6
!define NAYAKA_QUIET B0AAA0
; Windows messages take colors as blue, green, red.
!define NAYAKA_BAR 0x2E4AC2
!define NAYAKA_BAR_BACK 0x322D2A

SetFont "Segoe UI" 9
MiscButtonText "&Back" "&Next" "Cancel" "&Close"
InstallButtonText "&Install"
UninstallButtonText "&Uninstall"

!define MUI_BGCOLOR ${NAYAKA_BG}
!define MUI_TEXTCOLOR ${NAYAKA_TEXT}
!define MUI_INSTFILESPAGE_COLORS "${NAYAKA_TEXT} ${NAYAKA_FIELD}"
!define MUI_HEADERIMAGE_RIGHT

!define MUI_WELCOMEPAGE_TITLE "Install Nayaka"
!define MUI_WELCOMEPAGE_TEXT "Nayaka runs your coding agents side by side on this computer, and shows every change before you merge it.$\r$\n$\r$\nIt is installed for your account only, so Windows does not ask for an administrator."
!define MUI_PAGE_HEADER_TEXT "Where to install"
!define MUI_PAGE_HEADER_SUBTEXT "The suggested folder is fine for most people."
!define MUI_DIRECTORYPAGE_TEXT_TOP "Nayaka goes into this folder. Your projects stay where they are."

!macro NSIS_HOOK_PREFINISHPAGE
  ; Continue by itself after a good installation. After a failed one the page stays, with its details.
  !undef MUI_FINISHPAGE_NOAUTOCLOSE
  !define MUI_FINISHPAGE_TITLE "Nayaka is installed"
  !define MUI_FINISHPAGE_TEXT "Open it, connect an agent, and choose the folder of your project."
  !define MUI_FINISHPAGE_RUN_TEXT "Open Nayaka now"
!macroend

; Every page of the installer and the uninstaller calls NayakaPaint once its controls exist.
!macroundef MUI_PAGE_FUNCTION_CUSTOM
!macro MUI_PAGE_FUNCTION_CUSTOM TYPE
  !ifdef MUI_PAGE_CUSTOMFUNCTION_${TYPE}
    Call "${MUI_PAGE_CUSTOMFUNCTION_${TYPE}}"
    !undef MUI_PAGE_CUSTOMFUNCTION_${TYPE}
  !endif
  !if "${TYPE}" == "SHOW"
    Call ${MUI_PAGE_UNINSTALLER_FUNCPREFIX}NayakaPaint
  !endif
!macroend
; The page of Tauri for an older version has no such call. Setting the focus is the last thing it does.
!undef NSD_SetFocus
!define NSD_SetFocus "!insertmacro NAYAKA_FOCUS "
!macro NAYAKA_FOCUS HWND
  !insertmacro __NSD_SetFocus ${HWND}
  Call NayakaPaint
!macroend
!define MUI_CUSTOMFUNCTION_GUIINIT NayakaPaint
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.NayakaPaint

; Paints the controls directly inside PARENT. IMAGE is the picture for its bitmap control.
; $3 is the scale of the screen, $7 becomes 1 when a picture was found.
!macro NAYAKA_PAINT_INSIDE PARENT IMAGE
  StrCpy $7 0
  StrCpy $1 0
  ${Do}
    FindWindow $1 "" "" ${PARENT} $1
    ${If} $1 = 0
      ${ExitDo}
    ${EndIf}
    System::Call "user32::GetClassName(p$1, t.r2, i64)"
    System::Call "user32::GetWindowLong(p$1, i-16)i.r4"
    ${If} $2 == "Static"
      IntOp $5 $4 & 0x1F
      ${If} $5 = 0xE ; a picture, drawn for this screen scale and centered on its own color
        StrCpy $7 1
        InitPluginsDir
        ${If} $3 = 200
          File "/oname=$PLUGINSDIR\${IMAGE}.bmp" "${__FILEDIR__}\${IMAGE}-200.bmp"
        ${ElseIf} $3 = 150
          File "/oname=$PLUGINSDIR\${IMAGE}.bmp" "${__FILEDIR__}\${IMAGE}-150.bmp"
        ${ElseIf} $3 = 125
          File "/oname=$PLUGINSDIR\${IMAGE}.bmp" "${__FILEDIR__}\${IMAGE}-125.bmp"
        ${Else}
          File "/oname=$PLUGINSDIR\${IMAGE}.bmp" "${__FILEDIR__}\${IMAGE}-100.bmp"
        ${EndIf}
        IntOp $4 $4 | 0x200
        System::Call "user32::SetWindowLong(p$1, i-16, ir4)"
        System::Call "user32::LoadImage(p0, t'$PLUGINSDIR\${IMAGE}.bmp', i0, i0, i0, i0x10)p.r6"
        SendMessage $1 0x172 0 $6
        !if "${IMAGE}" == "side"
          SetCtlColors $1 "" ${NAYAKA_SIDE}
        !else
          SetCtlColors $1 "" ${NAYAKA_BG}
        !endif
      ${ElseIf} $5 = 0x10 ; a line
        ShowWindow $1 ${SW_HIDE}
      ${Else}
        SetCtlColors $1 ${NAYAKA_TEXT} ${NAYAKA_BG}
        !if "${IMAGE}" == "side"
        ${If} $7 = 1 ; the title comes right after the big picture
          StrCpy $7 2
          CreateFont $6 "Segoe UI Semibold" 17 400
          SendMessage $1 ${WM_SETFONT} $6 1
        ${EndIf}
        !endif
      ${EndIf}
    ${ElseIf} $2 == "Button"
      IntOp $5 $4 & 0xF
      ${If} $5 = 7 ; the frame around the folder
        ShowWindow $1 ${SW_HIDE}
      ${Else}
        ${If} $5 > 1 ; check boxes and radio buttons only take a text color without their theme
          System::Call "uxtheme::SetWindowTheme(p$1, w' ', w' ')"
          IntOp $4 $4 | 0x8000
          System::Call "user32::SetWindowLong(p$1, i-16, ir4)"
        ${Else}
          System::Call "uxtheme::#133(p$1, i1)"
          System::Call "uxtheme::SetWindowTheme(p$1, w'DarkMode_Explorer', p0)"
        ${EndIf}
        SetCtlColors $1 ${NAYAKA_TEXT} ${NAYAKA_BG}
      ${EndIf}
    ${ElseIf} $2 == "Edit"
      System::Call "uxtheme::SetWindowTheme(p$1, w'DarkMode_CFD', p0)"
      SetCtlColors $1 ${NAYAKA_TEXT} ${NAYAKA_FIELD}
    ${ElseIf} $2 == "SysListView32"
      System::Call "uxtheme::#133(p$1, i1)"
      System::Call "uxtheme::SetWindowTheme(p$1, w'DarkMode_Explorer', p0)"
    ${ElseIf} $2 == "msctls_progress32"
      System::Call "uxtheme::SetWindowTheme(p$1, w' ', w' ')"
      System::Call "user32::SetWindowLong(p$1, i-20, i0)"
      System::Call "user32::SetWindowPos(p$1, p0, i0, i0, i0, i0, i0x37)"
      SendMessage $1 0x409 0 ${NAYAKA_BAR}
      SendMessage $1 0x2001 0 ${NAYAKA_BAR_BACK}
    ${EndIf}
  ${Loop}
!macroend

!macro NAYAKA_HIDE ID
  GetDlgItem $1 $HWNDPARENT ${ID}
  ShowWindow $1 ${SW_HIDE}
!macroend

; Moves a control. The numbers are dialog units, so they follow the font and the screen scale.
!macro NAYAKA_MOVE PARENT ID X Y WIDTH HEIGHT
  GetDlgItem $1 ${PARENT} ${ID}
  System::Call "*(i${X}, i${Y}, i${WIDTH}, i${HEIGHT})p.r2"
  System::Call "user32::MapDialogRect(p${PARENT}, pr2)"
  System::Call "*$2(i.r4, i.r5, i.r6, i.r8)"
  System::Free $2
  System::Call "user32::MoveWindow(p$1, ir4, ir5, ir6, ir8, i1)"
!macroend

!macro NAYAKA_PAINT UN
  Function ${UN}NayakaPaint
    System::Store "S"
    ${IfNot} ${IsHighContrastModeActive}
      System::Call "user32::GetDpiForWindow(p$HWNDPARENT)i.r0"
      ${If} $0 > 144
        StrCpy $3 200
      ${ElseIf} $0 > 120
        StrCpy $3 150
      ${ElseIf} $0 > 96
        StrCpy $3 125
      ${Else}
        StrCpy $3 100
      ${EndIf}
      ; Dark title bar and dark buttons. An older Windows does not know these calls and skips them.
      System::Call "dwmapi::DwmSetWindowAttribute(p$HWNDPARENT, i20, *i1, i4)"
      System::Call "uxtheme::#135(i2)"
      System::Call "uxtheme::#133(p$HWNDPARENT, i1)"

      SetCtlColors $HWNDPARENT ${NAYAKA_TEXT} ${NAYAKA_BG}
      !insertmacro NAYAKA_PAINT_INSIDE $HWNDPARENT head
      ; MUI shows these again on every page: the lines and the copyright text above the buttons.
      !insertmacro NAYAKA_HIDE 1035
      !insertmacro NAYAKA_HIDE 1045
      !insertmacro NAYAKA_HIDE 1028
      !insertmacro NAYAKA_HIDE 1256
      GetDlgItem $1 $HWNDPARENT 1038
      SetCtlColors $1 ${NAYAKA_QUIET} ${NAYAKA_BG}

      ; The page before this one can still be there, so paint every page that is found.
      StrCpy $0 0
      StrCpy $9 0
      ${Do}
        FindWindow $0 "#32770" "" $HWNDPARENT $0
        ${If} $0 = 0
          ${ExitDo}
        ${EndIf}
        StrCpy $9 1
        SetCtlColors $0 ${NAYAKA_TEXT} ${NAYAKA_BG}
        !insertmacro NAYAKA_PAINT_INSIDE $0 side
        GetDlgItem $1 $0 1019
        ${If} $1 <> 0 ; the folder page: the field moves up to its text, and the next click installs
          !insertmacro NAYAKA_MOVE $0 1006 0 0 300 10
          !insertmacro NAYAKA_MOVE $0 1019 0 20 236 13
          !insertmacro NAYAKA_MOVE $0 1001 242 19 58 15
          !insertmacro NAYAKA_MOVE $0 1023 0 46 300 9
          !insertmacro NAYAKA_MOVE $0 1024 0 57 300 9
          GetDlgItem $1 $HWNDPARENT 1
          SendMessage $1 ${WM_SETTEXT} 0 "STR:&Install"
        ${EndIf}
      ${Loop}
      ${If} $9 = 0
        ; Before the first page: the title of a page is larger and lines up with the text below it.
        !insertmacro NAYAKA_MOVE $HWNDPARENT 1037 15 9 220 14
        !insertmacro NAYAKA_MOVE $HWNDPARENT 1038 15 24 220 10
        !insertmacro NAYAKA_MOVE $HWNDPARENT 1046 296 0 34 35
        GetDlgItem $1 $HWNDPARENT 1037
        CreateFont $6 "Segoe UI Semibold" 13 400
        SendMessage $1 ${WM_SETFONT} $6 1
      ${EndIf}
      ; Draw all of it again once this page stands alone: the page before it covers the N at the top right.
      System::Call "user32::RedrawWindow(p$HWNDPARENT, p0, p0, i0x85)"
    ${EndIf}
    System::Store "L"
  FunctionEnd
!macroend
!insertmacro NAYAKA_PAINT ""
!insertmacro NAYAKA_PAINT "un."

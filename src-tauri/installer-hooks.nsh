; Manual install must prefer connor's existing E: location over the C:
; default (C: space is tight; the app lives at
; E:\muse\ShanshuiDispatch-windows). Only redirects when the target is
; still the NSIS default dir (no explicit /D= from the updater/CI) and
; the E: exe already exists. Data/profiles stay in E:\muse\shanshui-dispatch.
!macro NSIS_HOOK_PREINSTALL
  StrCmp $INSTDIR "$LOCALAPPDATA\$\u5C71$\u6C34$\u76F8$\u9022$\u8C03$\u5EA6$\u53F0" 0 uac_hook_done
  IfFileExists "E:\muse\ShanshuiDispatch-windows\unified-ai-control.exe" 0 uac_hook_done
    StrCpy $INSTDIR "E:\muse\ShanshuiDispatch-windows"
  uac_hook_done:
!macroend

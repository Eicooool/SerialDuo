!define MUI_LANGDLL_ALWAYSSHOW
!define MUI_LANGDLL_ALLLANGUAGES
!define MUI_LANGDLL_WINDOWTITLE "SerialDuo"
!define MUI_LANGDLL_INFO "请选择安装语言 / Select a language"

!macro NSIS_HOOK_POSTINSTALL
  ; The app defaults to Chinese. Seed English only for a new profile.
  ${If} $LANGUAGE == ${LANG_ENGLISH}
    SetOutPath "$INSTDIR\config"
    SetOverwrite off
    File "/oname=settings.json" "${TAURIDIR}\installer\english.json"
    SetOverwrite on
    SetOutPath "$INSTDIR"
  ${EndIf}
!macroend

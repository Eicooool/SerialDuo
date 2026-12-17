!define MUI_LANGDLL_ALWAYSSHOW
!define MUI_LANGDLL_ALLLANGUAGES
!define MUI_LANGDLL_WINDOWTITLE "SerialDuo"
!define MUI_LANGDLL_INFO "请选择安装语言 / Select a language"

!macro NSIS_HOOK_POSTINSTALL
  SetOutPath "$INSTDIR\config"
  SetOverwrite off
  ${If} $LANGUAGE == ${LANG_ENGLISH}
    File "/oname=settings.json" "${TAURIDIR}\installer\english.json"
  ${Else}
    File "/oname=settings.json" "${TAURIDIR}\installer\chinese.json"
  ${EndIf}
  SetOverwrite on
  SetOutPath "$INSTDIR"
!macroend

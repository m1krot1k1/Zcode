# ui-voice-dictation

Renderer-side voice dictation.

- One owner: `voiceDictationController` holds the active capture, selected model
  and language, and the Lexical range it inserted. The Composer never starts a
  second capture or keeps a parallel transcript.
- The controller also owns the setup state: dictation starts only after the user
  picked an installed model themselves. The Composer control reads that state and
  never decides on its own whether dictation may start.
- The platform port is `IPlatformService.voiceDictation` (desktop only). Web and
  remote surfaces do not render the entry.
- Live text is written through the existing Lexical editor handle
  (`beginVoiceDictation` / `applyVoiceDictation` / `cancelVoiceDictation` /
  `finishVoiceDictation`); stable text is never revised, the tentative tail is
  replaced, cancel removes only the range inserted by this dictation, and send
  closes the range without erasing the text that is being submitted.
- The Composer exposes one dictation control: idle it is the mic; while listening the
  same button becomes the stop control (red square-in-circle + localized label), with a
  compact level meter beside it. There is no separate cancel/stop overlay or duplicate
  actions: pressing the control (or its label) finalizes the dictation.
- The in-app shortcut is hold-to-talk plus tap-twice-to-keep-listening. A global
  shortcut is out of scope for this module.
- The setup dialog is rendered only when the controller opens it. The listening state
  is owned by the composer control, not by a second floating panel.

Contract: `index.ts` exports the hook and the two Composer controls. Tests cover
the editor range operations and the single stop control; the Host owns the engine
and model downloads.
